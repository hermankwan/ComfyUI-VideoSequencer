# ComfyUI-VideoSequencer

![Version](https://img.shields.io/badge/version-0.1.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)
![ComfyUI](https://img.shields.io/badge/ComfyUI-custom%20node-orange)

**Batch video generation for ComfyUI.** One step = one clip:
a first frame (plus an optional last frame or reference video)
and one prompt go through your video model, segment by segment.
Interrupt any time, save a checkpoint, resume at the next clip.

Works with Wan, MiniMax H3, LTX, Hunyuan, FramePack, CogVideoX,
and other video models.

Derived from
[ComfyUI-ImageSequencer](https://github.com/hermankwan/ComfyUI-ImageSequencer),
the all-purpose batch image generation toolkit for ComfyUI
(text-to-image and image-to-image, prompt sequences, checkpoint resume).
Both packs can be installed together (separate `vseq` namespace).

![VideoSequencer workflow](assets/vidseq_workflow.png)

## Quick start

Right-click the canvas → `video/sequencer`, or search `VideoSeq`.

| Wire | From → To |
|---|---|
| First frames | Loader `IMAGE` or `SEQUENCE` → Queuer `first_frame` |
| Last frames (optional) | Second Loader → Queuer `last_frame` |
| Reference videos (optional) | Loader (`output_method` = `ref_video`) `REF_VIDEO` → Queuer `ref_video` |
| Prompts | Loader `PROMPTS` → Queuer `prompts` |
| To your model | Queuer `FIRST_FRAME` / `LAST_FRAME` / `REF_VIDEO` / `PROMPT` → model inputs |
| Preview | Model `VIDEO` → Viewer `video_a` |
| Save | Model `VIDEO` (or decoded `IMAGE` frames) → Saver `video` / `images` |
| Progress | Queuer `MAX_TOTAL` → Timer `total_counts`; Queuer `INDEX` → Saver `index` |

Then press **Queue all** on the Queuer. It runs one segment
per queue item until the batch is done.

## The five nodes

| Node | What it does | Guide |
|---|---|---|
| **VideoSeq Loader** | Loads first/last-frame images, reference videos, and a prompt sequence | [EN](docs/vidseq_loader_user_guide_en.md) \| [CN](docs/vidseq_loader_user_guide_cn.md) |
| **VideoSeq Queuer** | Steps through segments, wraps shorter slots, holds checkpoints | [EN](docs/vidseq_queuer_user_guide_en.md) \| [CN](docs/vidseq_queuer_user_guide_cn.md) |
| **VideoSeq Viewer** | Plays segments, one filmstrip card per segment, A/B compare | [EN](docs/vidseq_viewer_user_guide_en.md) \| [CN](docs/vidseq_viewer_user_guide_cn.md) |
| **VideoSeq Timer** | Compute / total clocks and ETA, with `[x / N]` progress | [EN](docs/vidseq_timer_user_guide_en.md) \| [CN](docs/vidseq_timer_user_guide_cn.md) |
| **VideoSeq Saver** | Saves one mp4/webm/mov clip per segment, can merge them | [EN](docs/vidseq_saver_user_guide_en.md) \| [CN](docs/vidseq_saver_user_guide_cn.md) |

## Last frame modes

Set `last_frame_mode` on the Queuer.

| Mode | Last frame comes from | Segment total |
|---|---|---|
| `none` (default) | Nothing. `LAST_FRAME` is `None` — leave it unwired | max(first frames, prompts) |
| `next` | The next item of the `first_frame` sequence (wraps) | max(prompts, keyframes − 1) |
| `chained` | The previous segment's last frame, saved by the Saver | prompts (or a wired `total`) |
| `slot` | The `last_frame` input (second Loader, wraps) | max(first, last, prompts) |

Notes:

- Reference videos count into the total and wrap, in every mode.
- A wired `total` caps the segment count, in every mode.
- In `none` / `chained`, a wired `LAST_FRAME` warns and blocks
  Queue all (the `minimax` anchor below is the one exception).
- In `chained`, only first frame #1 is used. Loading many first
  frames warns and blocks instead of silently ignoring them.
- `slot` requires the `last_frame` input.

## Model presets

Set `model_preset` on the Queuer. There is no number to tune.

| Preset | Use for | Chained behaviour |
|---|---|---|
| `generic` (default) | Wan, LTX, FramePack, Hunyuan, CogVideoX, all other models | No anchoring. Leave `LAST_FRAME` unwired |
| `minimax` | MiniMax H3 | Every 3rd segment ends on the original first frame, pulling drift (oily skin, colour creep) back |

For `minimax`, wire `LAST_FRAME` **directly** to the model's
end-frame input:

- Non-anchor segments carry `None`. Only the model's optional
  end-frame input accepts that.
- Never put Scale Image to Total Pixels or any IMAGE node in
  between — it errors on `None`.
- No Scale node is needed: `LAST_FRAME` already matches the
  `FIRST_FRAME` canvas.
- Six segments anchor segments 3 and 6.

![Chained MiniMax H3 workflow, LAST_FRAME wired directly](assets/vidseq_chained_workflow.png)

The same direct-wire rule applies in `next` / `slot` mode.
Models whose end frame is a guide node that requires an image
(e.g. LTX guides) cannot take `None` — keep them on `generic`
and use `next` / `slot` for explicit first/last-frame work.

## Example workflows

Bundled under `example_workflows/`. Each opens with a
**Start here** note and a **Model Links** note (exact
file names and download links).

| File | What it shows | Needs |
|---|---|---|
| `wan2_2_14b_vidseq_example_v1_i2v_t2v.json` | Wan 2.2 14B chained segments; switchable to text-to-video (steps in the note) | ComfyUI-GGUF + Wan 2.2 14B GGUF pair |
| `minimax_h3_vidseq_example_v1_i2v.json` | MiniMax H3 chained segments with minimax re-anchoring and native audio | FastVideo FastH3 8-step + H3 encoder/VAEs |
| `vidseq_single_instance_example.json` | Prompt-sequence demo, one segment per prompt | No model, no third-party pack |
| `vidseq_multi_instance_example.json` | First/last-frame, mixed slots and wrap demo | No model, no third-party pack |

In the multi-instance example, **Loader C** (reference video)
ships **bypassed and unwired on purpose**. It is only there to
show how a reference-video source is added: if the Queuer were
linked to Loader C while it has no reference videos loaded,
Queue all would error, so never activate or wire it empty.
To use it, load a reference-video folder in Loader C first
(`output_method` is already `ref_video`), then un-bypass it
(right-click → Bypass, or Ctrl+B) and wire its `REF_VIDEO`
output to Queuer `ref_video`. Reference videos then count
into the total and wrap like the other slots. The same steps
are in that workflow's **Start here** note.

## Prompt examples

Bundled under `prompts/`. Pick one example subfolder
(for example `prompts/camera_moves`) in the Loader prompt
editor. Each subfolder holds one `prompts.json`.

| Folder | For |
|---|---|
| `continuous_5s` | One first frame → 6 chained 5-second segments (about 30 s). Camera moves only; subject and scene stay anchored |
| `single_image_actions` | One image, a sequence of actions |
| `camera_moves` | Camera-motion prompts |
| `first_last_transition` | First-frame → last-frame transitions |
| `ref_video_transfer` | Follow a reference video's motion or style |
| `product_showcase` | Product shots |
| `portrait_motion` | Portrait movement |

Writing your own continuous sequence:

- Anchor every segment to the reference frame: same subject,
  setting, lighting, style. Nothing added or removed.
- Give each segment one camera move.
- End each prompt on the exact state the next one starts from.
- No cuts, no new characters or locations mid-sequence.

## Negative prompts

There is no separate negative-prompt output: Queuer `PROMPT`
is the (positive) prompt for the segment. Most current video
models need no negative prompt, or take positive and negative
wording together in one prompt.

| Case | How |
|---|---|
| Same negative every segment | Wire a standard or third-party text-encode node straight to the model's negative input, outside the Queuer |
| Different negative per segment | Hold the negative sequence in a second Loader's `PROMPTS`, stepped like any other prompt sequence |

## Merging segments

Turn on Saver `merge_segments`:

- When the final segment saves, segments 1..total are joined
  into `<source_folder>_complete.<format>` beside the clips.
- Segment clips are kept.
- In `chained` / `next`, the duplicated boundary frame is
  dropped. In `none` / `slot`, every frame is kept.
- Segments are normalized to the first segment's size/fps
  (audio to 48 kHz stereo) before joining.

Requirements:

- Each segment needs its own file: put `%index`, `%counter`,
  or `%prompt_name` in `filename_template`.
- All segments share dimensions, fps, and format.
- A missing segment reports `Merge failed: ...` in `REPORT`;
  the segment itself still saves. Rerun the missing segment,
  then rerun the final one to merge.

Advanced editing and transitions stay with third-party tools.

## Checkpoint resume

- **Queue all** runs the batch. Interrupt stops it.
- Save a checkpoint (💾), then load it (🚩) later — even after
  refresh, reopen, or a crash — and Queue all resumes at the
  next unfinished segment.
- **Hold** reruns the current segment without advancing,
  for tuning parameters.
- **Reset** clears the checkpoint and member state.
  It never deletes saved clips.
- Prompt Clear is two-stage: the first Clear parks prompts as
  pending (prompt Reload or 🚩 restores them); Clear again
  removes them permanently, and resume then blocks with an
  error instead of running with an empty prompt.

## Sizing (avoid stretching)

- `FIRST_FRAME` size is the segment canvas. Wire the model
  width/height to match it, not to a fixed size.
- Queuer `uniform_max_side` on + `proportional_only` on
  (recommended): long side capped at `target_max_side`,
  aspect ratio kept, never upscaled.
- If the model takes width/height inputs, run `FIRST_FRAME`
  through core **Scale Image to Total Pixels**
  (`resolution_steps` 32), then **Get Image Size** on the
  scaled image into model width/height.
- For merging, keep one size and aspect ratio for the batch.

## Common problems

| Problem | Fix |
|---|---|
| Queue all blocked, `LAST_FRAME` wired in `none`/`chained` | Unwire it, or switch mode. Only `minimax` chained may wire it |
| Error after activating Loader C in the multi example | It ships bypassed because an empty `ref_video` source errors. Load reference videos first, then un-bypass and wire `REF_VIDEO` → Queuer `ref_video` |
| Scale node errors on `None` | Wire `LAST_FRAME` directly to the model end-frame input |
| Chained batch blocked with many first frames | Load one first frame, or use `none` / `next` |
| Skin gets oilier segment after segment (MiniMax H3) | Set `model_preset` = `minimax` and wire `LAST_FRAME` directly |
| `Merge failed: ...` in REPORT | Give each segment its own filename; rerun missing, then final segment |
| Resume blocked after clearing prompts | Reload the prompts, or Reset the checkpoint |
| Clip looks stretched | Match model width/height to `FIRST_FRAME` (see Sizing) |
| No audio in saved clip | Saver `audio_mode` = `auto`, and the model must output audio |

## Installation

**Option 1 — ComfyUI-Manager (recommended)**

1. Open ComfyUI-Manager and search for `VideoSequencer`.
2. Install **ComfyUI-VideoSequencer**.
3. Restart ComfyUI.

**Option 2 — Git clone**

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/hermankwan/ComfyUI-VideoSequencer.git
```

Then restart ComfyUI. There is no `requirements.txt` step:
the only declared dependencies are `aiohttp` and `Pillow`
(in `pyproject.toml`), and both normally ship with ComfyUI.

One extra tool is needed for saving clips: `ffmpeg` on PATH
(or `pip install imageio-ffmpeg` in the ComfyUI environment).
The Saver uses it to encode and merge clips, and the Loader
uses it for reference-video thumbnails.

To verify the install, right-click the canvas and look for
`video/sequencer`, or search `VideoSeq`.

## Requirements

- Tested on ComfyUI 0.50.0, legacy and Nodes 2.0 renderers.
  It should also work on other ComfyUI versions; no hard
  version floor is declared.
- `ffmpeg` on PATH (or imageio-ffmpeg) for saving clips,
  merging segments, and reference-video thumbnails.
- Dependencies `aiohttp` and `Pillow` (declared in
  `pyproject.toml`; both normally ship with ComfyUI).

## Status

v0.1.0 initial release: five VideoSeq nodes with first/last-frame,
reference-video and prompt sequences, checkpoint resume,
chained segments with MiniMax re-anchoring, segment merging,
and bundled prompt examples.
See [CHANGELOG.md](CHANGELOG.md) for release notes.

## License

Released under the [MIT License](LICENSE).

## Support

These nodes are free and open source. If they save you time, you can [buy me a coffee on Ko-fi](https://ko-fi.com/hermankwan). Thank you!

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5f5f?logo=ko-fi&logoColor=white)](https://ko-fi.com/hermankwan)
