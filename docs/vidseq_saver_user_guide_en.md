# VideoSeq Saver — User Guide

![VideoSeq Saver](../assets/vidseq_saver_ui.png)

## What it does

Saves one clip per segment under ComfyUI's `output` folder,
with templated folder and filename. Can merge all segments
into one complete video. Passes video/images/audio through
and outputs a text `REPORT` each run.

## Inputs and outputs

| Port | Meaning |
|---|---|
| `video` (in) | VIDEO object (e.g. MiniMax H3). Frames/audio extracted for saving |
| `images` (in) | Decoded frame batch (e.g. Wan VAEDecode), saved as one clip |
| `audio` (in, optional) | Soundtrack. Explicit `audio` wins over the video's own |
| `directory` (in) | Source folder, normally Loader `DIRECTORY` |
| `index` (in) | Current step, normally Queuer `INDEX`. Feeds `%index` |
| `VIDEO` / `IMAGES` / `AUDIO` (out) | Passthrough |
| `REPORT` (out) | Plain-text summary of image/status/history items |

## Parameters

| Parameter | Default | Meaning |
|---|---|---|
| `directory` | empty | Output base is ComfyUI `output`; see `prefix` |
| `index` | 0 | Current step |
| `counter` | 1 | Starting seed only; never rewritten by the program. `0` disables |
| `prefix` | `videos/%date/%source_folder` | Output subfolder template under `output` |
| `suffix` | `_generated` | Filename suffix |
| `filename_template` | `%filename%suffix` | Filename template; never creates subfolders |
| `embed_text` | empty | Text written to the clip `description` metadata tag |
| `overwrite_mode` | `unique` | `unique` adds `_1`, `_2`…; `overwrite` replaces; `skip` writes nothing but counts the segment done |
| `audio_mode` | `auto` | `auto` muxes audio when present; `off` saves silent clips |
| `merge_segments` | off | Join segments 1..total into one complete clip on the final segment |
| `crf` | 18 | Quality 0–51, lower is better/larger. Ignored by prores |
| `fps` | 0 | 0 uses the VIDEO frame rate, else 24 |
| `format` | `mp4` | `mp4` / `webm` / `mov` |
| `codec` | `auto` | See table below |
| `save_workflow` | off | Store prompt+workflow JSON in the `comment` tag |

Parameter order ends with `save_workflow` last.

## Format and codec

| `format` | `codec` auto | Allowed codecs |
|---|---|---|
| `mp4` | h264 | h264 / h265 / av1 |
| `webm` | vp9 | vp9 / av1 |
| `mov` | prores | prores / h264 / h265 |

Other pairings error. Metadata is readable with ffprobe
(webm shows DESCRIPTION / COMMENT).

## Template variables

Use in `prefix`, `filename_template`, and `embed_text`:

| Variable | Expands to |
|---|---|
| `%filename` | Source filename, or prompt `name` |
| `%suffix` | The `suffix` value |
| `%index` | Current step |
| `%counter` / `%counter<N>` | Counter, optionally zero-padded to N digits |
| `%date` / `%time` | Today / now. `%date` is always today |
| `%source_folder` | Source folder leaf; empty for individually picked files |
| `%copyright` / `%year` / `%user` | © symbol / year / OS display name |
| `%prompt_name` / `%prompt` | Prompt name / prompt text |

- The expanded `prefix` can never escape `output`.
- Illegal filename characters become `_`.
- A quiet `Example:` line shows the exact next path;
  hover for the full path.
- `embed_text` shows one line in the node; edit multi-line
  text in the expand editor (variable insert buttons on top).

## Merging segments

With `merge_segments` on, the final segment joins 1..total
into `<source_folder>_complete.<format>` beside the clips.

- Segment clips are kept. Same codec/crf/audio/metadata.
- Segments normalize to the first segment's size/fps,
  audio to 48 kHz stereo.
- `chained` / `next`: duplicated boundary frame dropped.
  `none` / `slot`: every frame kept.
- Audio is kept when `audio_mode` is `auto` and every
  segment has an audio stream.
- Each segment needs its own file (`%index`, `%counter`, or
  `%prompt_name` in `filename_template`), same size/fps/format.
- Failure reports `Merge failed: ...` in `REPORT`; the segment
  still saves. Rerun the missing segment, then the final one.
- `overwrite_mode` applies to the complete file too.

## Panel and history

| Tab | Shows |
|---|---|
| Image | Name, type, location, resolution, size, time of the selected record |
| Status | Saved / skipped / completed counters and next counter (fields configurable, right-click) |
| History | Every saved/skipped clip, newest first, global sequence number. Click to open, right-click for its folder |

`REPORT` always lists all items, regardless of Status fields.

## Notes

- Connected to a Queuer, the Saver is a member: counters,
  history, and parameters follow checkpoint resume.
  In `chained` mode it also saves the last frame the next
  segment starts from.
- Unconnected, it is a generic saver; history lives in memory.
- Queuer Reset never deletes saved clips.
- `audio_mode` only affects the saved file, not the `AUDIO`
  passthrough.
