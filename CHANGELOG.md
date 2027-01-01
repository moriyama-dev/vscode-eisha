# Changelog

## Unreleased

- Play both sides of video comparisons with sound in Source Control, including staged changes.

## 0.2.0

- **Move to New Window**: a button in the player, and a command, put the player into a window of its own, for example on another screen. The video stays at the same position. **Move Back to Main Window** brings it back.
- New setting `eisha.openIn`: with `newWindow`, videos open in a window of their own, and share it while it is open.
- A player whose tab is dragged into another window keeps its position.

## 0.1.0

First release.

- Plays MP4, M4V, MOV, WebM and MKV videos in an editor tab, with sound.
- Converts what VS Code cannot play (AAC and Opus sound, VP9 video and others) while it plays, so sound starts within about a second.
- Uses the `ffmpeg` installed on the machine when there is one, and a built-in converter otherwise.
- Playback keys are regular key bindings: change them in the Keyboard Shortcuts editor.
- Settings for the seek steps, the speed list, the starting speed, resuming and autoplay.
- English and Japanese.
- Commands to report an issue or request a feature with the environment filled in.
