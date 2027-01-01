import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Converter, StreamHandle } from './converter';
import type { MediaInfo } from './core/media-info';
import { STREAM_AUDIO_MIME, planPlayback, streamVideoMime, type PlaybackPlan } from './core/plan';
import type {
  HostMessage,
  PlayerAction,
  PlayerCommand,
  PlayerInspection,
  PlayerNotice,
  TrackKind,
  UnplayableReason,
  WebviewMessage,
  WindowPlace,
} from './core/protocol';
import type { PlayerDocument } from './document';
import { playerHtml } from './html';
import type { Services } from './services';
import { playerStrings } from './strings';

const DEFAULT_FPS = 30;

const ACTION_COMMANDS: Record<PlayerAction, string> = {
  installFfmpeg: 'eisha.installFfmpeg',
  checkFfmpeg: 'eisha.checkFfmpeg',
  reportIssue: 'eisha.reportIssue',
  openSettings: 'eisha.openSettings',
};

/** How long after asking for it a page may take to load again. */
const RELOAD_MS = 5000;

function isTrack(value: unknown): value is TrackKind {
  return value === 'audio' || value === 'video';
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** `mp4: h264 + aac`, for issue reports. */
function describeFormats(info: MediaInfo, extension: string): string {
  const tracks = [info.video?.codec, info.audio?.codec].filter((codec) => codec !== undefined).join(' + ');
  return `${extension.replace('.', '') || 'unknown'}: ${tracks || 'no tracks'}`;
}

/** What a player asks of whoever keeps the players. */
export interface SessionHost {
  focusChanged(): void;
  move(session: PlayerSession, to: WindowPlace): void;
}

/** One open video: its webview and the ffmpeg processes converting for it. */
export class PlayerSession implements vscode.Disposable {
  focused = false;
  /** Column the player was in before it was given a window of its own. */
  origin: vscode.ViewColumn | undefined;
  private isFloating = false;
  /** Where the player last said it was. A page that is loaded again goes on from there. */
  private progress: { time: number; playing: boolean } | null = null;
  private started = false;
  private reloadExpectedUntil = 0;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly streams = new Map<TrackKind, { gen: number; handle: StreamHandle }>();
  private converter: Converter | null = null;
  private info: MediaInfo | null = null;
  private plan: PlaybackPlan | null = null;
  private disposed = false;
  private readonly inspections = new Map<number, (state: PlayerInspection) => void>();
  private nextInspection = 0;
  private readonly readyTimeout?: NodeJS.Timeout;

  constructor(
    private readonly services: Services,
    readonly document: PlayerDocument,
    readonly panel: vscode.WebviewPanel,
    readonly standalone: boolean,
    private readonly host: SessionHost,
  ) {
    const extensionUri = services.context.extensionUri;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extensionUri, 'dist'),
        vscode.Uri.joinPath(extensionUri, 'media'),
        vscode.Uri.joinPath(document.source, '..'),
      ],
    };
    this.disposables.push(
      panel.webview.onDidReceiveMessage((message: WebviewMessage) => this.receive(message)),
      panel.onDidChangeViewState(() => {
        if (!panel.active && this.focused) {
          this.focused = false;
          this.host.focusChanged();
        }
      }),
    );
    panel.webview.html = playerHtml(panel.webview, extensionUri);
    // When two webviews first open together, one can stay blank without ever
    // sending ready. Retry just once, before any playback or conversion starts.
    if (!standalone) {
      this.readyTimeout = setTimeout(() => this.reload(), 3000);
    }
  }

  /** The original editor URI, independent of any temporary playback file. */
  get uri(): vscode.Uri {
    return this.document.uri;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.readyTimeout);
    this.stopStreams();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  /** Runs a player command, such as a key binding, inside the webview. */
  command(name: PlayerCommand, arg?: number): void {
    this.post({ type: 'command', name, arg });
  }

  /** Asks the player what it is doing. Used by the tests. */
  inspect(): Promise<PlayerInspection> {
    return new Promise((resolve) => {
      const id = this.nextInspection++;
      this.inspections.set(id, resolve);
      this.post({ type: 'inspect', id });
    });
  }

  pushSettings(): void {
    this.post({ type: 'settings', settings: this.services.settings() });
  }

  /** Whether this player was moved into a window of its own, and has not been moved by hand since. */
  get floating(): boolean {
    return this.isFloating;
  }

  set floating(value: boolean) {
    this.isFloating = value;
    this.post({ type: 'floating', floating: value });
  }

  /**
   * Says that the page is about to be loaded again on purpose. The editor does
   * that by itself when a player changes windows, which is how a move by hand
   * is noticed.
   */
  expectReload(): void {
    this.reloadExpectedUntil = Date.now() + RELOAD_MS;
  }

  /** Starts over, for example after ffmpeg was installed. */
  reload(): void {
    this.expectReload();
    this.stopStreams();
    // The page carries a fresh nonce, so setting it again loads it anew; it then asks for the video.
    this.panel.webview.html = playerHtml(this.panel.webview, this.services.context.extensionUri);
  }

  private post(message: HostMessage): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  private receive(message: WebviewMessage): void {
    switch (message.type) {
      case 'ready':
        clearTimeout(this.readyTimeout);
        if (this.started && Date.now() > this.reloadExpectedUntil) {
          // The user moved the player between windows; which one it is in now cannot be told.
          this.isFloating = false;
        }
        this.started = true;
        this.stopStreams();
        void this.load();
        break;
      case 'stream':
        if (isTrack(message.track) && isTime(message.time) && Number.isInteger(message.gen)) {
          this.startTrack(message.track, message.gen, message.time);
        }
        break;
      case 'flow': {
        const stream = isTrack(message.track) ? this.streams.get(message.track) : undefined;
        if (stream && stream.gen === message.gen) {
          if (message.paused) {
            stream.handle.pause();
          } else {
            stream.handle.resume();
          }
        }
        break;
      }
      case 'state':
        if (isTime(message.time) && isTime(message.volume) && isTime(message.speed)) {
          void this.services.savePosition(this.uri, message.time, isTime(message.duration) ? message.duration : 0);
          void this.services.savePrefs({
            speed: message.speed,
            volume: Math.min(1, message.volume),
            muted: message.muted === true,
          });
        }
        break;
      case 'progress':
        if (isTime(message.time)) {
          this.progress = { time: message.time, playing: message.playing === true };
        }
        break;
      case 'focus':
        this.focused = message.focused === true;
        this.host.focusChanged();
        break;
      case 'action':
        if (Object.hasOwn(ACTION_COMMANDS, message.name)) {
          void vscode.commands.executeCommand(ACTION_COMMANDS[message.name]);
        }
        break;
      case 'move':
        if (message.to === 'newWindow' || message.to === 'mainWindow') {
          this.host.move(this, message.to);
        }
        break;
      case 'inspection':
        this.inspections.get(message.id)?.(message.state);
        this.inspections.delete(message.id);
        break;
      case 'problem':
        this.services.log.warn(`player: ${String(message.message).slice(0, 500)}`);
        break;
    }
  }

  private async load(): Promise<void> {
    const strings = playerStrings();
    const unplayable = (reason: UnplayableReason, detail = ''): void =>
      this.post({ type: 'unplayable', reason, detail, strings });

    const { source } = this.document;
    const file = source.scheme === 'file' ? source.fsPath : null;
    const extension = path.extname(this.uri.path);
    this.converter = file ? await this.services.converter() : null;
    this.info = null;
    this.plan = null;

    let formats = '';
    if (this.converter && file) {
      try {
        this.info = await this.converter.probe(file);
      } catch (error) {
        this.services.log.error(`could not read the file: ${error instanceof Error ? error.message : String(error)}`);
        unplayable('unreadable');
        return;
      }
      this.plan = planPlayback(this.info, this.converter.engine);
      formats = describeFormats(this.info, extension);
      this.services.lastVideo = formats;
    }
    if (this.disposed) {
      return;
    }
    const plan = this.plan;
    if (plan?.video.mode === 'none') {
      unplayable('noVideo');
      return;
    }
    if (plan?.video.mode === 'unsupported') {
      unplayable('needsFfmpeg', formats);
      return;
    }

    let notice: PlayerNotice | null = null;
    if (plan?.audio.mode === 'unsupported') {
      notice = 'soundNeedsFfmpeg';
    } else if (plan?.video.mode === 'stream' && plan.video.method === 'transcode-vp8') {
      notice = 'slowVideo';
    }

    const prefs = this.services.startPrefs();
    const settings = this.services.settings();
    this.post({
      type: 'init',
      // Without a converter, the file is handed to the editor's own player as it is.
      video:
        plan?.video.mode === 'stream'
          ? { mode: 'stream', mime: streamVideoMime(plan.video.method) }
          : { mode: 'direct', src: this.panel.webview.asWebviewUri(source).toString() },
      audio: plan?.audio.mode === 'stream' ? { mode: 'stream', mime: STREAM_AUDIO_MIME } : { mode: 'direct' },
      duration: this.info?.duration ?? null,
      fps: this.info?.video?.fps ?? DEFAULT_FPS,
      startTime: this.progress?.time ?? this.services.startPosition(this.uri),
      speed: prefs.speed,
      volume: prefs.volume,
      muted: prefs.muted,
      settings,
      autoplay: this.progress?.playing ?? settings.autoplay,
      floating: this.floating,
      canMove: this.standalone,
      canConvert: this.converter !== null,
      notice,
      formats,
      strings,
    });
  }

  private startTrack(track: TrackKind, gen: number, time: number): void {
    this.streams.get(track)?.handle.kill();
    this.streams.delete(track);
    const { converter, info, plan } = this;
    if (!converter || !info || !plan || this.document.source.scheme !== 'file') {
      return;
    }
    const file = this.document.source.fsPath;
    let request;
    if (track === 'audio') {
      request = { track, file, start: time, sampleRate: info.audio?.sampleRate ?? 0 };
    } else if (plan.video.mode === 'stream') {
      request = { track, file, start: time, method: plan.video.method };
    } else {
      return;
    }
    const handle = converter.start(request, {
      onStart: (began) => this.post({ type: 'began', track, gen, time: began }),
      onData: (data) => this.post({ type: 'chunk', track, gen, data }),
      onEnd: (error) => {
        if (error === null) {
          this.post({ type: 'end', track, gen });
        } else {
          this.services.log.error(`converting the ${track} failed: ${error}`);
          this.post({ type: 'streamError', track, gen, message: error.split('\n').pop() ?? error });
        }
      },
    });
    this.streams.set(track, { gen, handle });
  }

  private stopStreams(): void {
    for (const stream of this.streams.values()) {
      stream.handle.kill();
    }
    this.streams.clear();
  }
}
