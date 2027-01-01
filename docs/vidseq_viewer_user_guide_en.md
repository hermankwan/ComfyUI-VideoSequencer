# VideoSeq Viewer — User Guide

![VideoSeq Viewer](../assets/vidseq_viewer_ui.png)

## What it does

Plays the segments as they are generated. One filmstrip card
per segment — a 5-second clip is one card, not a pile of frames.
Supports A/B comparison and passes video/audio through.

## Inputs and outputs

| Port | Meaning |
|---|---|
| `video_a` (in) | Segment video: a core VIDEO object (e.g. MiniMax H3, LoadVideo, CreateVideo) |
| `video_b` (in, optional) | Compare video for A/B wipe/toggle |
| `audio` (in, optional) | Soundtrack passthrough; defaults to the video's own audio |
| `directory` (in, optional) | Source folder, normally from Loader `DIRECTORY` |
| `VIDEO` (out) | Passthrough of `video_a` |
| `AUDIO` (out) | Passthrough audio |

Frames and audio come from the VIDEO object's components.
The filmstrip plays the extracted frames with the segment
soundtrack in sync. ♪ marks segments that have audio.

## Playback

| Action | Result |
|---|---|
| Click the big preview | Play continuously through the following segments |
| Click a filmstrip card | Play only that segment |
| Hover the preview | Show play/pause, paging arrows, speaker |
| Speaker | Muted icon when silent; volume slider + time when audio |
| Mouse wheel | Zoom; drag to pan. Works during playback |
| Edge arrows | Page between segments; shown only where a neighbour exists |

Controls are hover-only. The empty state shows no controls.

## A/B compare

- Wire both `video_a` and `video_b` to enable A/B.
- **Wipe**: drag the divider to compare both sides.
- **Toggle**: flip between A and B.
- Disconnecting either input disables A/B.

## Notes

- Connected to a Queuer, the Viewer is a member: its segments
  and A/B mode follow checkpoint resume and Reset.
- Unconnected, it works standalone on any VIDEO input,
  including at the end of a chain.
- Viewer needs no step wiring; segment position is tracked
  internally.
