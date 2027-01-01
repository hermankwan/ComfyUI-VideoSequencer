// © 2027 Herman Kwan | Released under the MIT License
// web/js/nodes/queuer_total.js
// Pure Queuer total readout, last_frame_mode totals, and mode warnings.
// @layer engine
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

export const LAST_FRAME_MODES = Object.freeze(["none", "next", "chained", "slot"]);
export const MODEL_PRESETS = Object.freeze(["generic", "minimax"]);
// Pre-release preset spellings read as current names (wan = generic).
export const MODEL_PRESET_ALIASES = Object.freeze({
  minimax_h3: "minimax", wan: "generic", wan_2_2: "generic",
});
// Chained anti-drift anchor cadence per preset (MiniMax creeps, generic does not).
export const MODEL_PRESET_ANCHOR_EVERY = Object.freeze({
  generic: 0, minimax: 3,
});

export function normalizeModelPreset(value) {
  const raw = String(value || "generic").toLowerCase();
  const preset = MODEL_PRESET_ALIASES[raw] || raw;
  return MODEL_PRESETS.includes(preset) ? preset : "generic";
}

export function presetAnchorEvery(value) {
  return MODEL_PRESET_ANCHOR_EVERY[normalizeModelPreset(value)];
}

export function normalizeLastFrameMode(value) {
  const mode = String(value || "none").toLowerCase();
  return LAST_FRAME_MODES.includes(mode) ? mode : "none";
}

const count = (value) => Math.max(0, Math.floor(Number(value) || 0));

// Segment count before the optional wired total cap, per last_frame_mode.
// none: first/prompt wrap. slot: first/last/prompt wrap. next: K keyframes
// make K-1 segments; more prompts cycle the pairs, wrap pair included.
// chained: prompts drive; a wired total may drive when prompts are absent.
export function modeLongest({ mode = "none", slotCounts = [0, 0], promptCount = 0, refCount = 0 } = {}) {
  const first = count(slotCounts?.[0]);
  const last = count(slotCounts?.[1]);
  const prompts = count(promptCount);
  let base;
  switch (normalizeLastFrameMode(mode)) {
    case "slot": base = Math.max(first, last, prompts); break;
    case "next": base = Math.max(prompts, Math.max(first - 1, 0)); break;
    case "chained": base = prompts; break;
    default: base = Math.max(first, prompts);
  }
  // Reference videos wrap like any other slot in every mode.
  return Math.max(base, count(refCount));
}

export function computeModeTotal({ mode = "none", slotCounts = [0, 0],
  promptCount = 0, refCount = 0, totalLimit = 0 } = {}) {
  const longest = modeLongest({ mode, slotCounts, promptCount, refCount });
  const limit = count(totalLimit);
  if (longest <= 0) return limit;
  return limit > 0 ? Math.min(longest, limit) : longest;
}

// Mode wiring problems warn in the dombox and block Queue all; the backend
// raises the same checks for a manual Queue. Counts may still be resolving
// at restore, so empty-count warnings need a settled read (countsKnown).
// Anchor segments are the multiples of the preset cadence (3, 6, ...).
export function isAnchorSegment(index, anchorEvery) {
  const n = count(anchorEvery);
  const i = count(index);
  return n > 0 && i > 0 && i % n === 0;
}

export function lastFrameModeWarning({
  mode = "none",
  firstConnected = false,
  lastConnected = false,
  lastOutputWired = false,
  promptsConnected = false,
  totalLimit = 0,
  countsKnown = true,
  firstCount = 0,
  lastCount = 0,
  promptCount = 0,
  modelPreset = "generic",
} = {}) {
  const m = normalizeLastFrameMode(mode);
  const anchorOn = m === "chained" && presetAnchorEvery(modelPreset) > 0;
  if ((m === "none" || (m === "chained" && !anchorOn)) && lastOutputWired) {
    return `last_frame_mode is ${m}: LAST_FRAME carries no image. Disconnect it, switch mode to next/slot, or choose model_preset minimax in chained mode.`;
  }
  if (anchorOn && !lastOutputWired) {
    return "model_preset is minimax in chained mode: wire LAST_FRAME directly to the model end-frame input (no Scale node in between: other segments carry None), or choose model_preset generic.";
  }
  if (!countsKnown) return "";
  // chained starts segment 1 from first_frame #1 and every later segment
  // from the previous segment's last frame, so extra first frames would
  // be silently ignored (101 loaded + 6 prompts read Total: 6). Block
  // instead of letting the unused images look like a total bug.
  if (m === "chained" && count(firstCount) > 1) {
    const total = count(promptCount) > 0 ? count(promptCount) : count(totalLimit);
    return `chained uses only first_frame #1: ${count(firstCount)} loaded, ` +
      `${count(firstCount) - 1} unused; Total follows Prompts (${total}). ` +
      "Load one first frame, or switch last_frame_mode to none/next.";
  }
  if ((m === "none" || m === "chained") && count(lastCount) > 0) {
    return `last_frame_mode is ${m}: the last_frame input (${count(lastCount)} loaded) ` +
      "is unused. Disconnect it or switch mode to slot.";
  }
  if (m === "slot" && !lastConnected) {
    return "last_frame_mode is slot: connect a second Loader to last_frame.";
  }
  if (m === "next" && !firstConnected) {
    return "last_frame_mode is next: connect a Loader to first_frame.";
  }
  if (m === "chained" && !firstConnected) {
    return "last_frame_mode is chained: connect a Loader to first_frame for segment 1.";
  }
  if (m === "chained" && !promptsConnected && count(totalLimit) <= 0) {
    return "last_frame_mode is chained: prompts set the segment total; connect prompts.";
  }
  return "";
}

// (auto) means the total input is unconnected; a wired limit reads as max.
export function formatQueuerTotalText({ total = 0, connected = false } = {}) {
  const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
  return connected ? `Total: ${safeTotal} (max)` : `Total: ${safeTotal} (auto)`;
}

// Slot counts read f.frm/l.frm/r.vid, ref included even at zero;
// the prompt count follows a pipe. Total sits on the Index line below,
// since it includes the prompts.
export function formatQueuerSlotSummary({
  slotCounts = [0, 0],
  promptCount = 0,
  refCount = 0,
} = {}) {
  const first = count(slotCounts?.[0]);
  const last = count(slotCounts?.[1]);
  return `Slot: f.frm= ${first}; l.frm= ${last}; r.vid= ${count(refCount)} ` +
    `| Prompts: ${count(promptCount)}`;
}

// A still-connected slot whose count cannot be resolved on a restore or
// connection resync (an external passthrough source, a Loader still
// restoring) keeps its previous count while progress exists, so the
// total never collapses under an interrupted run. A disconnected slot
// or an authoritative resync (sequence changed, Rescan) drops to zero.
export function preserveUnresolvedSlotCounts({
  slotCounts = [0, 0],
  previousSlotCounts = [0, 0],
  connectedSlots = [false, false],
  hasProgress = false,
} = {}) {
  return [0, 1].map((i) => {
    const n = Math.max(0, Math.floor(Number(slotCounts?.[i]) || 0));
    const previous = Math.max(0, Math.floor(Number(previousSlotCounts?.[i]) || 0));
    if (n === 0 && previous > 0 && connectedSlots?.[i] && hasProgress) return previous;
    return n;
  });
}
