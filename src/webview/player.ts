import { formatSpeed, formatTime } from '../core/format';
import type {
  HostMessage,
  PlayerAction,
  PlayerCommand,
  PlayerInit,
  PlayerInspection,
  PlayerSettings,
  UnplayableReason,
  WebviewMessage,
} from '../core/protocol';
import { clampSpeed, stepSpeed } from '../core/settings';
import { StreamTrack } from './stream-track';

interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const post = (message: WebviewMessage): void => vscode.postMessage(message);

function $<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const stage = $('stage');
const video = $<HTMLVideoElement>('video');
const audio = $<HTMLAudioElement>('audio');
const spinner = $('spinner');
const bigPlay = $<HTMLButtonElement>('big-play');
const toast = $('toast');
const notice = $('notice');
const noticeText = $('notice-text');
const noticeActions = $('notice-actions');
const message = $('message');
const messageText = $('message-text');
const messageDetail = $('message-detail');
const messageActions = $('message-actions');
const timeline = $('timeline');
const timelineBuffered = $('timeline-buffered');
const timelinePlayed = $('timeline-played');
const timelineThumb = $('timeline-thumb');
const timelineHover = $('timeline-hover');
const playButton = $<HTMLButtonElement>('play');
const timeLabel = $('time');
const muteButton = $<HTMLButtonElement>('mute');
const volumeSlider = $<HTMLInputElement>('volume');
const speedButton = $<HTMLButtonElement>('speed');
const speedMenu = $('speed-menu');
const settingsButton = $<HTMLButtonElement>('settings');
const windowButton = $<HTMLButtonElement>('window');
const fullscreenButton = $<HTMLButtonElement>('fullscreen');

const TICK_MS = 100;
const IDLE_MS = 2500;
const SAVE_MS = 5000;
/** The host is told the position again once it has moved this many seconds. */
const REPORT_STEP = 1;
/** How long the picture waits for the sound before starting without it. */
const SOUND_WAIT_MS = 4000;
/** The sound is moved back in place when it is further than this from the picture. */
const MAX_DRIFT = 0.15;
/** Below this the sound is left alone; above it, it is eased back by playing it this much slower or faster. */
const SMALL_DRIFT = 0.03;
const DRIFT_NUDGE = 0.04;
const VOLUME_STEP = 0.05;
/** An MP3 encoder starts with about this much silence before the first real sample. */
const MP3_DELAY = 0.025;

function actionButton(label: string, action: PlayerAction): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'action';
  button.textContent = label;
  button.tabIndex = -1;
  button.addEventListener('click', () => post({ type: 'action', name: action }));
  return button;
}

function showUnplayable(reason: UnplayableReason, detail: string, strings: Record<string, string>): void {
  stage.classList.add('unplayable');
  messageText.textContent = strings[reason] ?? '';
  messageDetail.textContent = detail;
  messageActions.replaceChildren(
    ...(reason === 'needsFfmpeg'
      ? [actionButton(strings.installFfmpeg, 'installFfmpeg'), actionButton(strings.checkFfmpeg, 'checkFfmpeg')]
      : [actionButton(strings.reportIssue, 'reportIssue')]),
  );
  message.hidden = false;
}

class Player {
  private readonly strings: Record<string, string>;
  private settings: PlayerSettings;
  private floating: boolean;
  readonly videoTrack: StreamTrack | null = null;
  readonly audioTrack: StreamTrack | null = null;
  /** The element the volume applies to. */
  private readonly speaker: HTMLMediaElement;
  private knownDuration: number | null;
  private readonly fps: number;
  private wantPlaying = false;
  private soundDeadline = 0;
  private pendingSeek: number | null;
  private dragging = false;
  private dragTime = 0;
  private idleTimer: number | undefined;
  private toastTimer: number | undefined;
  private ensureTimer: number | undefined;
  private lastSave = 0;
  private reported = { time: -1, playing: false };
  private soundChecked = false;

  constructor(private readonly init: PlayerInit) {
    this.strings = init.strings;
    this.settings = init.settings;
    this.floating = init.floating;
    windowButton.hidden = !init.canMove;
    this.knownDuration = init.duration;
    this.fps = init.fps > 0 ? init.fps : 30;
    this.pendingSeek = init.startTime > 0 ? init.startTime : null;

    const clock = (): number => video.currentTime;
    if (init.audio.mode === 'stream') {
      this.audioTrack = new StreamTrack({
        kind: 'audio',
        element: audio,
        mime: init.audio.mime,
        duration: null,
        lead: 0,
        slack: 15,
        high: 120,
        low: 60,
        sequence: true,
        delay: MP3_DELAY,
        post,
        clock,
        onError: (detail) => this.soundFailed(detail),
      });
      // The picture's own sound track, if the editor could decode it after all, must not play twice.
      video.muted = true;
      this.speaker = audio;
    } else {
      this.speaker = video;
    }

    if (init.video.mode === 'stream') {
      this.videoTrack = new StreamTrack({
        kind: 'video',
        element: video,
        mime: init.video.mime,
        duration: init.duration,
        lead: 1,
        slack: 3,
        high: 40,
        low: 15,
        sequence: false,
        delay: 0,
        post,
        clock,
        onError: (detail) => this.videoFailed(detail),
      });
    } else {
      video.src = init.video.src;
    }

    this.label();
    this.buildSpeedMenu();
    this.speaker.volume = init.volume;
    this.speaker.muted = init.muted;
    this.applySpeed(init.speed);
    this.listen();

    const startTime = init.startTime;
    this.videoTrack?.ensure(startTime);
    this.audioTrack?.ensure(startTime);
    if (init.autoplay && !this.soundNeedsClick()) {
      this.play();
    } else {
      bigPlay.hidden = false;
    }
    if (init.notice) {
      this.showNotice(`${this.strings[init.notice]} (${init.formats})`, [
        actionButton(this.strings.installFfmpeg, 'installFfmpeg'),
        actionButton(this.strings.checkFfmpeg, 'checkFfmpeg'),
      ]);
    }
    window.setInterval(() => this.tick(), TICK_MS);
    this.render();
  }

  // --- commands -----------------------------------------------------------

  run(name: PlayerCommand, arg?: number): void {
    const t = this.time();
    switch (name) {
      case 'togglePlay':
        this.togglePlay();
        break;
      case 'seekBackward':
        this.seek(t - this.settings.seekStep);
        break;
      case 'seekForward':
        this.seek(t + this.settings.seekStep);
        break;
      case 'seekBackwardLarge':
        this.seek(t - this.settings.largeSeekStep);
        break;
      case 'seekForwardLarge':
        this.seek(t + this.settings.largeSeekStep);
        break;
      case 'frameBackward':
        this.pause();
        this.seek(t - 1 / this.fps, false);
        break;
      case 'frameForward':
        this.pause();
        this.seek(t + 1 / this.fps, false);
        break;
      case 'jumpToStart':
        this.seek(0);
        break;
      case 'jumpToPercent':
        if (typeof arg === 'number' && this.duration() > 0) {
          this.seek((this.duration() * Math.min(100, Math.max(0, arg))) / 100);
        }
        break;
      case 'speedUp':
        this.setSpeed(stepSpeed(this.settings.speeds, video.playbackRate, 1));
        break;
      case 'speedDown':
        this.setSpeed(stepSpeed(this.settings.speeds, video.playbackRate, -1));
        break;
      case 'resetSpeed':
        this.setSpeed(1);
        break;
      case 'volumeUp':
        this.setVolume(this.speaker.volume + VOLUME_STEP);
        break;
      case 'volumeDown':
        this.setVolume(this.speaker.volume - VOLUME_STEP);
        break;
      case 'toggleMute':
        this.toggleMute();
        break;
      case 'toggleFullscreen':
        this.toggleFullscreen();
        break;
    }
    this.wake();
  }

  inspect(): PlayerInspection {
    const sound = this.audioTrack ? audio : null;
    let soundBuffered = 0;
    for (let i = 0; i < audio.buffered.length; i++) {
      soundBuffered += audio.buffered.end(i) - audio.buffered.start(i);
    }
    return {
      phase: stage.classList.contains('unplayable') ? 'unplayable' : 'init',
      videoMode: this.init.video.mode,
      audioMode: this.init.audio.mode,
      time: this.time(),
      duration: this.duration(),
      paused: video.paused,
      muted: this.speaker.muted,
      speed: video.playbackRate,
      floating: this.floating,
      videoWidth: video.videoWidth,
      videoReadyState: video.readyState,
      videoBufferedStart: this.videoTrack && video.buffered.length > 0 ? video.buffered.start(0) : null,
      soundTime: sound ? sound.currentTime : null,
      soundPaused: sound ? sound.paused : null,
      soundBufferedSeconds: sound ? soundBuffered : null,
      notice: notice.hidden ? null : noticeText.textContent,
      message: message.hidden ? null : messageText.textContent,
    };
  }

  /** Whether the window button offers a window of the player's own, or the way back. */
  setFloating(floating: boolean): void {
    this.floating = floating;
    this.render();
  }

  updateSettings(settings: PlayerSettings): void {
    this.settings = settings;
    this.buildSpeedMenu();
  }

  // --- playback -----------------------------------------------------------

  private time(): number {
    return this.pendingSeek ?? video.currentTime;
  }

  private duration(): number {
    if (this.knownDuration !== null) {
      return this.knownDuration;
    }
    return Number.isFinite(video.duration) ? video.duration : 0;
  }

  private play(): void {
    this.wantPlaying = true;
    this.soundDeadline = performance.now() + SOUND_WAIT_MS;
    bigPlay.hidden = true;
    if (video.ended) {
      this.seek(0, false);
    }
    if (!this.audioTrack) {
      this.startVideo();
    }
    this.render();
  }

  private pause(): void {
    this.wantPlaying = false;
    video.pause();
    audio.pause();
    this.save();
    this.render();
  }

  private togglePlay(): void {
    if (this.wantPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  private startVideo(): void {
    video.play().catch(this.refused);
  }

  /**
   * Whether starting now is sure to be refused. Trying anyway would run the
   * picture for a moment and stop it, and a click during that moment would
   * count as a pause.
   */
  private soundNeedsClick(): boolean {
    // A separate sound element is refused until the page has been clicked, even when it is muted.
    // Sound inside the video itself is refused at once, which `refused` handles.
    return this.audioTrack !== null && !navigator.userActivation?.hasBeenActive;
  }

  /** The editor refuses to start sound until the page has been clicked or a key pressed; wait for that. */
  private readonly refused = (error: unknown): void => {
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      this.wantPlaying = false;
      video.pause();
      audio.pause();
      bigPlay.hidden = false;
      this.render();
    }
  };

  private seek(target: number, announce = true): void {
    const duration = this.duration();
    const time = Math.max(0, duration > 0 ? Math.min(target, duration) : target);
    if (video.readyState === HTMLMediaElement.HAVE_NOTHING) {
      this.pendingSeek = time;
    } else {
      video.currentTime = time;
    }
    this.scheduleEnsure(time);
    if (announce) {
      this.showToast(formatTime(time, duration >= 3600));
    }
    this.render();
  }

  /** Restarting a conversion on every step of a held key would be wasteful; wait until the seeking settles. */
  private scheduleEnsure(time: number): void {
    window.clearTimeout(this.ensureTimer);
    this.ensureTimer = window.setTimeout(() => {
      this.videoTrack?.ensure(time);
      this.audioTrack?.ensure(time);
    }, 120);
  }

  private setSpeed(speed: number): void {
    this.applySpeed(speed);
    this.showToast(formatSpeed(video.playbackRate));
    this.save();
  }

  private applySpeed(speed: number): void {
    const value = clampSpeed(speed);
    video.playbackRate = value;
    audio.playbackRate = value;
    speedButton.textContent = formatSpeed(value);
    for (const item of speedMenu.children) {
      item.classList.toggle('current', Math.abs(Number((item as HTMLElement).dataset.speed) - value) < 0.001);
    }
  }

  private setVolume(volume: number): void {
    const value = Math.min(1, Math.max(0, volume));
    this.speaker.volume = value;
    this.speaker.muted = value === 0;
    this.showToast(this.strings.volumeValue.replace('{0}', String(Math.round(value * 100))));
    this.save();
    this.render();
  }

  private toggleMute(): void {
    this.speaker.muted = !this.speaker.muted;
    if (!this.speaker.muted && this.speaker.volume === 0) {
      this.speaker.volume = 0.5;
    }
    this.showToast(
      this.speaker.muted
        ? this.strings.muted
        : this.strings.volumeValue.replace('{0}', String(Math.round(this.speaker.volume * 100))),
    );
    this.save();
    this.render();
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      stage.requestFullscreen().catch(() => undefined);
    }
  }

  /**
   * Moving the player to another window loads this page anew, so the host is
   * told where the player is; the new page then goes on from there. Called
   * whenever the controls are drawn, so a jump is told at once.
   */
  private report(always = false): void {
    const time = video.ended ? 0 : this.time();
    const playing = this.wantPlaying;
    if (always || playing !== this.reported.playing || Math.abs(time - this.reported.time) >= REPORT_STEP) {
      this.reported = { time, playing };
      post({ type: 'progress', time, playing });
    }
  }

  // --- the regular check --------------------------------------------------

  private tick(): void {
    this.videoTrack?.tick();
    this.audioTrack?.tick();
    const t = video.currentTime;

    if (this.audioTrack) {
      const silent = this.audioTrack.exhausted(t);
      const soundReady = silent || this.audioTrack.has(t, 0.25);
      if (this.wantPlaying && video.paused && !video.ended) {
        // Starting: give the sound a moment to arrive so both begin together.
        if (soundReady || performance.now() > this.soundDeadline) {
          this.startVideo();
        }
      }
      const running = !video.paused && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
      if (running && soundReady && !silent) {
        if (audio.paused) {
          audio.currentTime = t;
          // The muted picture may start by itself, but it must not run on without its sound.
          audio.play().catch(this.refused);
        } else {
          // Positive when the sound is ahead of the picture.
          const drift = audio.currentTime - t;
          const rate = video.playbackRate;
          if (Math.abs(drift) > MAX_DRIFT * Math.max(1, rate)) {
            audio.currentTime = t;
            audio.playbackRate = rate;
          } else if (Math.abs(drift) > SMALL_DRIFT) {
            // Close the gap by playing the sound a little slower or faster, which is not heard as a jump.
            audio.playbackRate = rate * (drift > 0 ? 1 - DRIFT_NUDGE : 1 + DRIFT_NUDGE);
          } else {
            audio.playbackRate = rate;
          }
        }
      } else if (!audio.paused) {
        audio.pause();
      }
    }

    if (this.wantPlaying && performance.now() - this.lastSave > SAVE_MS) {
      this.save();
    }
    this.checkSound();
    this.render();
  }

  /** Without ffmpeg the picture may play in silence; say why, once. */
  private checkSound(): void {
    if (this.soundChecked || this.init.canConvert || video.paused || video.currentTime < 2) {
      return;
    }
    this.soundChecked = true;
    const decoded = (video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount;
    if (decoded === 0) {
      this.showNotice(this.strings.noSound, [
        actionButton(this.strings.installFfmpeg, 'installFfmpeg'),
        actionButton(this.strings.checkFfmpeg, 'checkFfmpeg'),
      ]);
    }
  }

  private save(): void {
    this.lastSave = performance.now();
    post({
      type: 'state',
      time: video.ended ? 0 : this.time(),
      duration: this.duration(),
      speed: video.playbackRate,
      volume: this.speaker.volume,
      muted: this.speaker.muted,
    });
  }

  // --- problems -----------------------------------------------------------

  private soundFailed(detail: string): void {
    post({ type: 'problem', message: `sound: ${detail}` });
    this.showNotice(this.strings.soundFailed, [actionButton(this.strings.reportIssue, 'reportIssue')]);
  }

  private videoFailed(detail: string): void {
    post({ type: 'problem', message: `video: ${detail}` });
    this.wantPlaying = false;
    showUnplayable('unreadable', '', { ...this.strings, unreadable: this.strings.videoFailed });
  }

  private showNotice(text: string, actions: HTMLButtonElement[]): void {
    const close = document.createElement('button');
    close.className = 'action close';
    close.textContent = '×';
    close.tabIndex = -1;
    close.addEventListener('click', () => (notice.hidden = true));
    noticeText.textContent = text;
    noticeActions.replaceChildren(...actions, close);
    notice.hidden = false;
  }

  private showToast(text: string): void {
    toast.textContent = text;
    toast.hidden = false;
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => (toast.hidden = true), 900);
  }

  // --- the controls -------------------------------------------------------

  private label(): void {
    const s = this.strings;
    const set = (element: HTMLElement, text: string): void => {
      element.title = text;
      element.setAttribute('aria-label', text);
    };
    set(bigPlay, s.play);
    set(volumeSlider, s.volume);
    set(speedButton, s.speed);
    set(settingsButton, s.settings);
    set(timeline, s.seek);
  }

  private buildSpeedMenu(): void {
    speedMenu.replaceChildren(
      ...this.settings.speeds.map((speed) => {
        const item = document.createElement('button');
        item.textContent = formatSpeed(speed);
        item.dataset.speed = String(speed);
        item.tabIndex = -1;
        item.setAttribute('role', 'menuitem');
        item.addEventListener('click', () => {
          speedMenu.hidden = true;
          this.setSpeed(speed);
        });
        return item;
      }),
    );
    this.applySpeed(video.playbackRate);
  }

  private wake(): void {
    stage.classList.remove('idle');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.wantPlaying && speedMenu.hidden && !this.dragging) {
        stage.classList.add('idle');
      }
    }, IDLE_MS);
  }

  private timelineTime(event: PointerEvent): number {
    const box = timeline.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    return ratio * this.duration();
  }

  private listen(): void {
    video.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek !== null) {
        const time = this.pendingSeek;
        this.pendingSeek = null;
        video.currentTime = time;
      }
    });
    video.addEventListener('seeking', () => this.scheduleEnsure(video.currentTime));
    video.addEventListener('seeked', () => this.save());
    video.addEventListener('ended', () => {
      this.wantPlaying = false;
      audio.pause();
      this.save();
      this.wake();
      this.render();
    });
    video.addEventListener('error', () => {
      if (this.init.video.mode === 'direct') {
        post({ type: 'problem', message: `video element: ${video.error?.message ?? 'unknown error'}` });
        showUnplayable(this.init.canConvert ? 'unreadable' : 'needsFfmpeg', '', {
          ...this.strings,
          unreadable: this.strings.playbackFailed,
        });
      }
    });

    video.addEventListener('click', () => {
      this.togglePlay();
      this.wake();
    });
    video.addEventListener('dblclick', () => this.toggleFullscreen());
    bigPlay.addEventListener('click', () => this.play());
    playButton.addEventListener('click', () => this.togglePlay());
    muteButton.addEventListener('click', () => this.toggleMute());
    fullscreenButton.addEventListener('click', () => this.toggleFullscreen());
    windowButton.addEventListener('click', () => {
      this.report(true);
      post({ type: 'move', to: this.floating ? 'mainWindow' : 'newWindow' });
    });
    settingsButton.addEventListener('click', () => post({ type: 'action', name: 'openSettings' }));
    speedButton.addEventListener('click', () => (speedMenu.hidden = !speedMenu.hidden));
    document.addEventListener('pointerdown', (event) => {
      if (!speedMenu.hidden && !(event.target instanceof Node && $('speed-wrap').contains(event.target))) {
        speedMenu.hidden = true;
      }
    });

    volumeSlider.addEventListener('input', () => {
      const value = Number(volumeSlider.value);
      this.speaker.volume = value;
      this.speaker.muted = value === 0;
      this.render();
    });
    volumeSlider.addEventListener('change', () => {
      // Arrow keys belong to the key bindings, not to the slider.
      volumeSlider.blur();
      this.save();
    });

    timeline.addEventListener('pointerdown', (event) => {
      if (this.duration() <= 0) {
        return;
      }
      this.dragging = true;
      this.dragTime = this.timelineTime(event);
      timeline.setPointerCapture(event.pointerId);
      this.render();
    });
    timeline.addEventListener('pointermove', (event) => {
      const duration = this.duration();
      if (duration <= 0) {
        return;
      }
      const time = this.timelineTime(event);
      timelineHover.textContent = formatTime(time, duration >= 3600);
      timelineHover.style.left = `${(time / duration) * 100}%`;
      timelineHover.hidden = false;
      if (this.dragging) {
        this.dragTime = time;
        this.render();
      }
    });
    timeline.addEventListener('pointerleave', () => (timelineHover.hidden = true));
    const release = (event: PointerEvent): void => {
      if (!this.dragging) {
        return;
      }
      this.dragging = false;
      timeline.releasePointerCapture(event.pointerId);
      this.seek(this.dragTime, false);
    };
    timeline.addEventListener('pointerup', release);
    timeline.addEventListener('pointercancel', release);

    stage.addEventListener('pointermove', () => this.wake());
    document.addEventListener('fullscreenchange', () => this.render());
    document.addEventListener('visibilitychange', () => this.save());
    // Buttons keep no keyboard focus, so Space reaches the key binding instead of pressing the button again.
    document.addEventListener('focusin', (event) => {
      if (event.target instanceof HTMLButtonElement) {
        event.target.blur();
      }
    });
  }

  private render(): void {
    const s = this.strings;
    const duration = this.duration();
    const time = this.dragging ? this.dragTime : this.time();
    const ratio = duration > 0 ? Math.min(1, time / duration) : 0;

    stage.classList.toggle('playing', this.wantPlaying);
    stage.classList.toggle('muted', this.speaker.muted || this.speaker.volume === 0);
    stage.classList.toggle('fullscreen', document.fullscreenElement !== null);
    stage.classList.toggle('floating', this.floating);
    if (!this.wantPlaying) {
      stage.classList.remove('idle');
    }

    const playLabel = this.wantPlaying ? s.pause : s.play;
    playButton.title = playLabel;
    playButton.setAttribute('aria-label', playLabel);
    const muteLabel = this.speaker.muted ? s.unmute : s.mute;
    muteButton.title = muteLabel;
    muteButton.setAttribute('aria-label', muteLabel);
    const fullscreenLabel = document.fullscreenElement ? s.exitFullscreen : s.fullscreen;
    fullscreenButton.title = fullscreenLabel;
    fullscreenButton.setAttribute('aria-label', fullscreenLabel);
    const windowLabel = this.floating ? s.moveToMainWindow : s.moveToNewWindow;
    windowButton.title = windowLabel;
    windowButton.setAttribute('aria-label', windowLabel);

    timeLabel.textContent = `${formatTime(time, duration >= 3600)} / ${formatTime(duration, duration >= 3600)}`;
    timelinePlayed.style.width = `${ratio * 100}%`;
    timelineThumb.style.left = `${ratio * 100}%`;
    timeline.setAttribute('aria-valuemax', String(Math.round(duration)));
    timeline.setAttribute('aria-valuenow', String(Math.round(time)));

    let bufferedEnd = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= time + 0.5 && video.buffered.end(i) > bufferedEnd) {
        bufferedEnd = video.buffered.end(i);
      }
    }
    timelineBuffered.style.width = `${duration > 0 ? Math.min(1, bufferedEnd / duration) * 100 : 0}%`;

    if (document.activeElement !== volumeSlider) {
      volumeSlider.value = String(this.speaker.muted ? 0 : this.speaker.volume);
    }
    const waiting =
      this.wantPlaying &&
      !video.ended &&
      (video.paused || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA);
    spinner.hidden = !waiting;
    this.report();
  }
}

let player: Player | undefined;

function idleInspection(): PlayerInspection {
  return {
    phase: message.hidden ? 'loading' : 'unplayable',
    videoMode: null,
    audioMode: null,
    time: 0,
    duration: 0,
    paused: true,
    muted: false,
    speed: 1,
    floating: false,
    videoWidth: 0,
    videoReadyState: 0,
    videoBufferedStart: null,
    soundTime: null,
    soundPaused: null,
    soundBufferedSeconds: null,
    notice: null,
    message: message.hidden ? null : messageText.textContent,
  };
}

function deliver(data: HostMessage): void {
  switch (data.type) {
    case 'init':
      player ??= new Player(data);
      break;
    case 'unplayable':
      showUnplayable(data.reason, data.detail, data.strings);
      break;
    case 'began':
      player?.[`${data.track}Track`]?.began(data.gen, data.time);
      break;
    case 'chunk':
      player?.[`${data.track}Track`]?.push(data.gen, data.data);
      break;
    case 'end':
      player?.[`${data.track}Track`]?.finish(data.gen);
      break;
    case 'streamError':
      player?.[`${data.track}Track`]?.fail(data.gen, data.message);
      break;
    case 'command':
      player?.run(data.name, data.arg);
      break;
    case 'settings':
      player?.updateSettings(data.settings);
      break;
    case 'floating':
      player?.setFloating(data.floating);
      break;
    case 'inspect':
      post({ type: 'inspection', id: data.id, state: player?.inspect() ?? idleInspection() });
      break;
  }
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => deliver(event.data));
window.addEventListener('focus', () => post({ type: 'focus', focused: true }));
window.addEventListener('blur', () => post({ type: 'focus', focused: false }));

post({ type: 'ready' });
post({ type: 'focus', focused: document.hasFocus() });
