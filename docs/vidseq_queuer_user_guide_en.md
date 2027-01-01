# VideoSeq Queuer — User Guide

![VideoSeq Queuer](../assets/vidseq_queuer_ui.png)

## What it does

The driver of the batch. Each step it hands your model one
segment: first frame, optional last frame, optional reference
video, and one prompt. Shorter slots **wrap** to the longest.

It also owns **Queue all**, **Hold**, checkpoint save/load
(💾 / 🚩), and **Reset**.

## Inputs

| Input | Accepts |
|---|---|
| `first_frame` | Loader `IMAGE` / `SEQUENCE`, or any IMAGE batch (auto-detected) |
| `last_frame` | Second Loader, same as above. Used in `slot` mode |
| `ref_video` | Loader `REF_VIDEO`, or one plain video path string |
| `prompts` | Loader `PROMPTS` |
| `total` | Optional cap on the segment count |

## Outputs

| Output | Meaning |
|---|---|
| `FIRST_FRAME` | This segment's first frame |
| `LAST_FRAME` | This segment's last frame, or `None` |
| `REF_VIDEO` | Plain absolute path string of the current reference video |
| `PROMPT` | This segment's prompt text |
| `INDEX` | Current step (wire to Saver `index`) |
| `MAX_TOTAL` | Segment total (wire to Timer `total_counts`) |

Wire `REF_VIDEO` to a video loader's path input
(e.g. VHS LoadVideo) or a model's reference-video path input
(e.g. MiniMax H3).

## Parameters

| Parameter | Default | Meaning |
|---|---|---|
| `index` | 0 | Current step. Managed by Queue all; do not edit mid-run |
| `delay_sec` | 0 | Cooling pause between segments |
| `last_frame_mode` | `none` | See table below |
| `model_preset` | `generic` | See table below |
| `uniform_max_side` | off | Size frames proportionally to a long-side cap |
| `target_max_side` | 1024 | Long-side cap when sizing is on (e.g. 1280, 832) |
| `proportional_only` | on | On: keep aspect ratio. Off: centre-crop to a square |

## Last frame modes

| Mode | Last frame | Segment total |
|---|---|---|
| `none` | None. `LAST_FRAME` is `None` — leave unwired | max(first frames, prompts) |
| `next` | Next item of the `first_frame` sequence (wraps) | max(prompts, keyframes − 1); extra prompts cycle the pairs |
| `chained` | Previous segment's last frame, saved by the Saver | prompts (a wired `total` may drive instead) |
| `slot` | `last_frame` input (wraps) | max(first, last, prompts) |

- Reference videos count into the total and wrap, every mode.
- A wired `total` caps the count, every mode.
- In `none` / `chained`, a wired `LAST_FRAME` warns and blocks
  Queue all (except the `minimax` anchor below).
  A loaded `last_frame` input also warns as unused.
- In `chained`, only first frame #1 is used. A multi-image
  first-frame sequence warns and blocks instead of silently
  dropping the extra images.
- `slot` requires the `last_frame` input.

## Model presets

| Preset | Use for | Chained behaviour |
|---|---|---|
| `generic` (default) | Wan, LTX, FramePack, Hunyuan, CogVideoX, all other models | No anchoring. Leave `LAST_FRAME` unwired |
| `minimax` | MiniMax H3 | Every 3rd segment ends on the original first frame via `LAST_FRAME` |

For `minimax`:

- Wire `LAST_FRAME` **directly** to the model's end-frame input.
- Non-anchor segments carry `None`; only the model's optional
  end-frame input accepts that.
- Never insert Scale Image to Total Pixels or any IMAGE node —
  it errors on `None`. No Scale is needed: `LAST_FRAME`
  already matches the `FIRST_FRAME` canvas.
- Six segments anchor segments 3 and 6.

Same direct-wire rule in `next` / `slot` mode.
Guide-node end frames that require an image (e.g. LTX guides)
cannot take `None`: stay on `generic`, use `next` / `slot`.

## Sizing

| Setting | Result |
|---|---|
| `uniform_max_side` off | Native size passes through. Use when sources are already model-sized |
| On + `proportional_only` on (recommended) | Long side capped, aspect kept, never upscaled, aligned to a multiple of 16. `LAST_FRAME` is cover-cropped to the `FIRST_FRAME` canvas, never stretched |
| On + `proportional_only` off | Centre-crop to a square canvas. Only for square clips |

`FIRST_FRAME` size is the canvas: wire model width/height to
match. With width/height inputs, use core **Scale Image to
Total Pixels** (`resolution_steps` 32) on `FIRST_FRAME`, then
**Get Image Size** into model width/height. Sources smaller
than the cap stay small; upscale upstream if needed.

## Running a batch

| Control | Effect |
|---|---|
| **Queue all** | Run segment by segment to the end |
| Interrupt | Stop. Finished segments stay saved |
| 💾 Save checkpoint | Freeze progress, lists, prompts, member parameters |
| 🚩 Load checkpoint | Restore, then Queue all resumes at the next segment |
| **Hold** | Rerun the current segment without advancing (tuning) |
| **Reset** | Clear checkpoint and member state. Never deletes clips |

Checkpoint resume survives refresh, reopen, and crash.
Connected Loaders / Viewer / Saver / Timer are members:
their state follows the checkpoint. Unconnected nodes are
generic and untouched.

## Notes

- `PROMPT` is the segment's positive prompt; there is no
  negative-prompt output. Wire a fixed negative prompt from a
  standard or third-party text-encode node straight to the
  model's negative input, or hold a negative sequence in a
  second Loader's `PROMPTS`.
- The info line shows slot counts, prompts, index, and total.
- Warnings block Queue all instead of guessing: fix the wiring
  the warning names, then run.
- Permanently cleared prompts block resume until reloaded
  or Reset — never an empty-prompt run.
