# VideoSeq Loader — User Guide

![VideoSeq Loader](../assets/vidseq_loader_ui.png)

## What it does

Loads the material for a batch:

- first-frame (or last-frame) images, or
- reference videos, and
- a prompt sequence (always available, alongside any mode).

Use one Loader per role: one for first frames, a second for
last frames, a third in `ref_video` mode for reference videos.

## Outputs

| Output | Meaning |
|---|---|
| `IMAGE` | Image batch tensor (`output_method` = `image`) |
| `SEQUENCE` | Ordered file list (`output_method` = `sequence`) |
| `REF_VIDEO` | Ordered reference-video list (`output_method` = `ref_video`) |
| `DIRECTORY` | Source folder of the current item |
| `PROMPTS` | Prompt sequence, for Queuer `prompts` |
| `TOTAL` | Item count (images, or videos in `ref_video` mode) |

`IMAGE` / `SEQUENCE` / `REF_VIDEO` are mutually exclusive.
Inactive outputs grey out and refuse new links. Existing links
are never auto-disconnected, but running with an inactive
output connected fails with an explicit error.
`PROMPTS` is always active.

## Parameters

| Parameter | Default | Meaning |
|---|---|---|
| `output_method` | `image` | `image` = batch tensor. `sequence` = file list. `ref_video` = reference videos |
| `directory` | empty | Image folder, or reference-video folder in `ref_video` mode |
| `include_subfolders` | off | Also load files from subfolders |
| `file_types` | `all` | Image formats in image/sequence mode; video formats in `ref_video` mode |
| `sort_order` | `natural` | Order of files in the sequence |

- In `ref_video` mode, `file_types` shows only video formats
  (`video` = mp4/mov/webm/mkv/avi/m4v, or one format).
- In `image` / `sequence` mode it shows only image formats
  (`all` / png / jpg / webp / bmp / gif / tiff).
- Switching mode adjusts the value for you; same-family picks
  are kept.
- The dropzone accepts video files in `ref_video` mode and
  shows the first video's first frame as a thumbnail (ffmpeg).

## Prompt sequences

Prompts live in their own folder, chosen in the prompt editor.
They are fully separate from the image/video folder.

### Format

One folder, JSON files, strict `{name, prompt}` entries:

```json
{
  "version": 1,
  "prompts": [
    { "name": "seg01", "prompt": "Slow push-in, 5 seconds." },
    { "name": "seg02", "prompt": "Continue, gentle arc, 5 seconds." }
  ]
}
```

| Rule | Detail |
|---|---|
| One file, many prompts | A `prompts.json` with many entries |
| Many files, one prompt each | Also fine — they merge into one sequence |
| Merge order | `prompts.json` first, then other files in natural sort |
| Different projects | Put each project in its own subfolder |
| Multi-line prompts | Supported |
| Bad format | Rejected with an error naming the file and entry |
| `name` | Names the saved clip (`%prompt_name` in the Saver) |

Selecting a file in the editor only sets the file you edit.
The sequence is still every top-level JSON in the folder.

### Editor

- In-node table plus an expand window with a folder tree.
- Open a folder, create a new file, import external prompts
  (paste, or pick a `.txt` / `.csv` / `.json` file).
- Add, delete, and save entries. Reload re-reads the JSON
  after external edits.
- Split one multi-entry file into one `<name>.json` per entry,
  or join all files back into `prompts.json` (expand toolbar
  only; the original file(s) are deleted on Save).
- During a run, the editor highlights the current prompt.

### Clearing prompts (two stages)

| Action | Result |
|---|---|
| Clear once | Prompts park as pending. Prompt Reload or the Queuer 🚩 flag restores them, even after an unsaved reopen |
| Clear again while pending | Removed permanently. Checkpoint resume then blocks with an error until prompts are reloaded or the checkpoint is Reset |

It never resumes with an empty prompt. Clearing never deletes
the JSON files. Reload with prompts loaded re-reads from disk.

### Negative prompts

The sequence holds positive prompts only; there is no separate
negative-prompt output. For one negative prompt used by every
segment, wire a standard or third-party text-encode node
straight to the model's negative input. For a negative sequence,
hold it in a second Loader's `PROMPTS`.

## Common wiring

| Goal | Wiring |
|---|---|
| First frames | `IMAGE` or `SEQUENCE` → Queuer `first_frame` |
| Last frames | Second Loader → Queuer `last_frame` (Queuer `slot` mode) |
| Reference videos | `output_method` = `ref_video`, `REF_VIDEO` → Queuer `ref_video` |
| Prompts | `PROMPTS` → Queuer `prompts` |

## Notes

- Connected to a Queuer, the Loader is a member: its list and
  prompts freeze into checkpoints and resume with the run.
- Unconnected, it is a generic loader for any workflow.
- If the folder root has no images but subfolders do, the
  warning area offers **Include subfolders & reload**.
