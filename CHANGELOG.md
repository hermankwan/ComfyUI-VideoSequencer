# Changelog

## Unreleased

- **Lost-frame warning covers backend disconnects.** When the in-flight segment is found neither in the queue nor in history after a workflow switch or a backend disconnect/restart, the Queuer stops and now says so accurately: `The in-flight prompt was lost (workflow switch or backend disconnect); run stopped. Queue All to continue.`

## 0.1.0

- Initial release. Batch video generation for ComfyUI: one sequencer
  frame = one clip task (first frame, optional last frame, reference
  video, prompt sequence), with checkpoint resume so an interrupted
  batch continues from the next segment instead of restarting.
- VideoSeq Loader: image / sequence / ref_video modes, prompt-sequence
  editor (import, split/join, pending clear with Reload restore).
- VideoSeq Queuer: first_frame / last_frame / ref_video / prompts /
  total, last_frame_mode none / next / chained / slot, model_preset
  generic / minimax. Wan, LTX, FramePack, Hunyuan, CogVideoX and other
  models use generic (no anchoring); minimax re-anchors chained
  segments to the original first frame every 3rd segment via
  LAST_FRAME, wired directly to the model end-frame input.
- VideoSeq Viewer: one filmstrip card per segment, continuous vs
  single-segment playback, A/B wipe/toggle, hover controls, audio.
- VideoSeq Saver: mp4/webm/mov, codec/crf/audio_mode, merge_segments
  into one complete clip, embedded description/workflow metadata.
- VideoSeq Timer: compute/total clocks with ETA, total_counts input.
- Bundled prompt examples: continuous 5-second chained sequence,
  single-image actions, camera moves, first/last-frame transitions,
  reference-video transfer, product showcase, and portrait motion.
- Short, table-based README (installation steps, negative-prompt
  guidance) and per-node user guides (English and Chinese).
- Example workflows for Wan 2.2 14B (I2V, switchable to T2V)
  and MiniMax H3 chained segments, with in-canvas guides and
  model download links; workflow and per-node screenshots.
