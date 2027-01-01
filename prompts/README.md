# Bundled prompt examples

Ready-made prompt sequences for common VideoSequencer setups.
Each example is one subfolder with one `prompts.json` (6 prompts,
about 5 seconds each). The prompts are generic: they anchor to your
reference image or reference video and invent no person, clothing,
product, brand text or location, so they work with any first frame.

How to use one: in a VideoSeq Loader's prompt editor, choose the
example subfolder (for example `prompts/camera_moves`) as the prompt
folder. Choose the subfolder itself, not the top `prompts`
folder: the top folder holds no prompt file of its own.

Delete entries you do not need in the prompt editor, or copy a
folder and edit the copy. If your model uses a clip length other
than 5 seconds, change the "5 seconds" wording to match.

| Example folder | What it is for | Loader setup | Queuer `last_frame_mode` / `model_preset` | Wiring notes | Segments |
|---|---|---|---|---|---|
| `single_image_actions/` | One image, 6 different actions (idle, look around, step forward, wave, turn back, reach). Each segment is a separate clip from the same image. Best for a person or character image. | 1 Loader: `output_method` = `image`, load one picture, prompt folder = this folder | `none` / `generic` | Loader `IMAGE` → Queuer `first_frame`, `PROMPTS` → `prompts`; Queuer `FIRST_FRAME` + `PROMPT` → model. Leave `LAST_FRAME` unwired. Segments are independent, so leave Saver `merge_segments` off. | 6 |
| `camera_moves/` | One image, 6 camera moves (push-in, pull-back, orbit, pan, tilt, sideways track). Subject stays in place. | 1 Loader: `output_method` = `image`, load one picture, prompt folder = this folder | `none` / `generic` | Same wiring as `single_image_actions`. Leave `LAST_FRAME` unwired and `merge_segments` off; compare the 6 clips and keep the move you like. | 6 |
| `first_last_transition/` | First frame → last frame transitions (pose, camera, lighting, movement, scene state, zoom). | 2 Loaders: first frames on one, last frames on the other (`image` for one pair, `sequence` for many pairs); prompt folder = this folder on either Loader | `slot` / `generic` | First Loader → Queuer `first_frame`, second Loader → `last_frame`, `PROMPTS` → `prompts`. Wire Queuer `LAST_FRAME` **directly** to the model's end-frame input, with no Scale node in between. One pair + 6 prompts = 6 variants of the same pair; 6 pairs = one transition each. | 6 |
| `ref_video_transfer/` | Copy motion, camera, style or gestures from a reference video onto your first-frame subject, or extend a reference clip. Needs a model with a reference-video input (for example MiniMax H3). | Loader 1: `output_method` = `image`, load the first-frame picture, prompt folder = this folder. Loader 2: `output_method` = `ref_video`, load the reference video(s) | `none` / `generic` | Loader 1 `IMAGE` → Queuer `first_frame`, Loader 2 `REF_VIDEO` → Queuer `ref_video`, `PROMPTS` → `prompts`. Queuer `REF_VIDEO` is a plain video path string: wire it to the model's reference-video path input (or a video loader's path input). Leave `LAST_FRAME` unwired. | 6 |
| `product_showcase/` | Product clips from one product photo (hero push-in, orbit, turntable, detail close-up, light sweep, pull-back). Keeps the real shape, label and text; invents no brand or logo. | 1 Loader: `output_method` = `image`, load one product picture, prompt folder = this folder | `none` / `generic` | Same wiring as `single_image_actions`. Leave `LAST_FRAME` unwired and `merge_segments` off, or turn merging on to join the 6 shots into one showcase clip. | 6 |
| `portrait_motion/` | Portrait clips from one portrait photo (smile, blink and breathe, glance, head tilt, hair in breeze, soft laugh). Identity stays the same; skin stays matte, no oily shine. | 1 Loader: `output_method` = `image`, load one portrait picture, prompt folder = this folder | `none` / `generic` | Same wiring as `single_image_actions`. Leave `LAST_FRAME` unwired. For one long continuous portrait shot instead, use `continuous_5s/` with `chained` (and `minimax` on MiniMax H3). | 6 |
| `continuous_5s/` | One continuous shot of about 30 seconds from a single first frame: only the camera moves, segment by segment, matte natural skin throughout. | 1 Loader: `output_method` = `image`, load one first-frame picture, prompt folder = this folder | `chained` / `generic`, or `minimax` on MiniMax H3 | Loader `IMAGE` → Queuer `first_frame`, `PROMPTS` → `prompts`; each segment starts from the previous segment's last frame. On `minimax`, wire `LAST_FRAME` **directly** to the model's end-frame input (no Scale node in between); on `generic` leave it unwired. Turn Saver `merge_segments` on for one complete clip. | 6 |

Notes:

- `model_preset` only changes `chained` behaviour: `generic` for
  Wan, LTX and every other model, `minimax` only for MiniMax H3
  chained runs. In `none`/`slot` mode it has no effect.
- Segment total follows the longest slot: 1 image + 6 prompts runs
  6 segments, and shorter slots wrap around.
- These examples are positive prompts only. If your model
  needs a negative prompt, wire a fixed one from a standard or
  third-party text-encode node straight to the model's negative
  input; for a negative sequence, use a second Loader's
  `PROMPTS`. There is no separate negative-prompt output.
- Prompt `name` values become part of saved clip names via
  `%prompt_name`, so keep them short lowercase words with
  underscores when you edit a copy.
