/** Messages between the extension host and the player webview. */

export type TrackKind = 'audio' | 'video';

export interface PlayerSettings {
  seekStep: number;
  largeSeekStep: number;
  speeds: number[];
  autoplay: boolean;
}

export type VideoSource = { mode: 'direct'; src: string } | { mode: 'stream'; mime: string };
export type AudioSource = { mode: 'direct' } | { mode: 'stream'; mime: string };

export type UnplayableReason = 'needsFfmpeg' | 'noVideo' | 'unreadable';

/** Something worth telling the viewer while the video plays. */
export type PlayerNotice = 'soundNeedsFfmpeg' | 'slowVideo';

export interface PlayerInit {
  type: 'init';
  video: VideoSource;
  audio: AudioSource;
  /** Seconds, when ffprobe could tell. */
  duration: number | null;
  fps: number;
  startTime: number;
  speed: number;
  volume: number;
  muted: boolean;
  settings: PlayerSettings;
  /** Whether to start at once: the setting, or what the player was doing before its page was loaded again. */
  autoplay: boolean;
  /** Whether the host moved this player into a window of its own. */
  floating: boolean;
  /** Whether this player has a tab of its own to move between windows. */
  canMove: boolean;
  /** Whether a converter is at hand; without one, sound the editor cannot decode stays silent. */
  canConvert: boolean;
  notice: PlayerNotice | null;
  /** Formats of the file, shown with a notice. */
  formats: string;
  strings: Record<string, string>;
}

export type PlayerCommand =
  | 'togglePlay'
  | 'seekBackward'
  | 'seekForward'
  | 'seekBackwardLarge'
  | 'seekForwardLarge'
  | 'frameBackward'
  | 'frameForward'
  | 'jumpToStart'
  | 'jumpToPercent'
  | 'speedUp'
  | 'speedDown'
  | 'resetSpeed'
  | 'volumeUp'
  | 'volumeDown'
  | 'toggleMute'
  | 'toggleFullscreen';

export type HostMessage =
  | PlayerInit
  | { type: 'unplayable'; reason: UnplayableReason; detail: string; strings: Record<string, string> }
  /** The data that follows begins at `time`, not where it was asked to. */
  | { type: 'began'; track: TrackKind; gen: number; time: number }
  | { type: 'chunk'; track: TrackKind; gen: number; data: Uint8Array }
  | { type: 'end'; track: TrackKind; gen: number }
  | { type: 'streamError'; track: TrackKind; gen: number; message: string }
  | { type: 'command'; name: PlayerCommand; arg?: number }
  | { type: 'settings'; settings: PlayerSettings }
  | { type: 'floating'; floating: boolean }
  | { type: 'inspect'; id: number };

export type PlayerAction = 'installFfmpeg' | 'checkFfmpeg' | 'reportIssue' | 'openSettings';

/** Where the window button asks to be moved: a window of the player's own, or back among the other editors. */
export type WindowPlace = 'newWindow' | 'mainWindow';

export type WebviewMessage =
  | { type: 'ready' }
  /** Start (or restart) converting a track from `time` seconds. */
  | { type: 'stream'; track: TrackKind; gen: number; time: number }
  /** Hold or release the converter while the player has enough buffered. */
  | { type: 'flow'; track: TrackKind; gen: number; paused: boolean }
  | { type: 'state'; time: number; duration: number; speed: number; volume: number; muted: boolean }
  /** Where the player is, kept by the host so that a page loaded again goes on from there. */
  | { type: 'progress'; time: number; playing: boolean }
  | { type: 'focus'; focused: boolean }
  | { type: 'action'; name: PlayerAction }
  | { type: 'move'; to: WindowPlace }
  | { type: 'problem'; message: string }
  | { type: 'inspection'; id: number; state: PlayerInspection };

/** What the player is doing right now. Used by the tests. */
export interface PlayerInspection {
  /** `init` once a video is loaded, `unplayable` when a message is shown instead. */
  phase: 'loading' | 'init' | 'unplayable';
  videoMode: 'direct' | 'stream' | null;
  audioMode: 'direct' | 'stream' | null;
  time: number;
  duration: number;
  paused: boolean;
  muted: boolean;
  speed: number;
  /** Whether the window button offers to move the player back to the main window. */
  floating: boolean;
  videoWidth: number;
  videoReadyState: number;
  /** Start of the buffered picture around the current position, when it is converted. */
  videoBufferedStart: number | null;
  /** Position of the separately converted sound, when there is one. */
  soundTime: number | null;
  soundPaused: boolean | null;
  soundBufferedSeconds: number | null;
  notice: string | null;
  message: string | null;
}
