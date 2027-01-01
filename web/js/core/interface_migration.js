// © 2027 Herman Kwan | Released under the MIT License
// web/js/core/interface_migration.js
// Legacy slot migration: IMAGE_PATH, directory rename, Queuer slots, Loader order, Viewer/Saver VIDEO I/O, widget order, Timer rename.
// @layer core
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

import { applyQueuerSlotLabels } from "./membership.js";

// New output order per node; a legacy name mapping to null was removed and
// its links are dropped, never rebound onto a different slot by index.
// Loader order is IMAGE, SEQUENCE, REF_VIDEO, DIRECTORY, PROMPTS, TOTAL
// (legacy FIRST_FRAME becomes IMAGE, LAST_FRAME drops; rows remap
// by name, links follow names not indices); Queuer order is
// FIRST_FRAME, LAST_FRAME, REF_VIDEO,
// PROMPT, INDEX, MAX_TOTAL (IMAGE_1/2 become FIRST/LAST_FRAME, 3..5 drop).
export const LEGACY_OUTPUT_MAPS = Object.freeze({
  VideoSeqLoader: Object.freeze({
    IMAGE: 0, SEQUENCE: 1, FIRST_FRAME: 0, LAST_FRAME: null, REF_VIDEO: 2,
    DIRECTORY: 3, PROMPTS: 4, TOTAL: 5,
  }),
  VideoSeqQueuer: Object.freeze({
    IMAGE_1: 0, IMAGE_2: 1, IMAGE_3: null, IMAGE_4: null, IMAGE_5: null,
    FIRST_FRAME: 0, LAST_FRAME: 1, REF_VIDEO: 2, PROMPT: 3, INDEX: 4, MAX_TOTAL: 5, WIDTH: null, HEIGHT: null,
  }),
  // Viewer IMAGE becomes VIDEO (type change), Saver IMAGE
  // becomes IMAGES behind the new VIDEO output; links follow names.
  VideoSeqViewer: Object.freeze({ IMAGE: 0, VIDEO: 0, AUDIO: 1 }),
  VideoSeqSaver: Object.freeze({ VIDEO: 0, IMAGE: 1, IMAGES: 1, AUDIO: 2, REPORT: 3 }),
});

// Serialized row renamed in place so its links ride onto the new row.
const LEGACY_OUTPUT_ALIASES = Object.freeze({
  VideoSeqLoader: Object.freeze({ FIRST_FRAME: "IMAGE" }),
  VideoSeqQueuer: Object.freeze({ IMAGE_1: "FIRST_FRAME", IMAGE_2: "LAST_FRAME" }),
  VideoSeqViewer: Object.freeze({ IMAGE: "VIDEO" }),
  VideoSeqSaver: Object.freeze({ IMAGE: "IMAGES" }),
});

const NEW_OUTPUT_NAMES = Object.freeze({
  VideoSeqLoader: Object.freeze(["IMAGE", "SEQUENCE", "REF_VIDEO", "DIRECTORY", "PROMPTS", "TOTAL"]),
  VideoSeqQueuer: Object.freeze(["FIRST_FRAME", "LAST_FRAME", "REF_VIDEO", "PROMPT", "INDEX", "MAX_TOTAL"]),
  VideoSeqViewer: Object.freeze(["VIDEO", "AUDIO"]),
  VideoSeqSaver: Object.freeze(["VIDEO", "IMAGES", "AUDIO", "REPORT"]),
});

const NEW_OUTPUT_TYPES = Object.freeze({
  IMAGE: "IMAGE", SEQUENCE: "STRING", REF_VIDEO: "STRING", FIRST_FRAME: "IMAGE", LAST_FRAME: "IMAGE", TOTAL: "INT", DIRECTORY: "STRING", PROMPTS: "STRING",
  INDEX: "INT", MAX_TOTAL: "INT", PROMPT: "STRING", REPORT: "STRING",
  VIDEO: "VIDEO", AUDIO: "AUDIO", IMAGES: "IMAGE",
});

const SLOT_GREY_COLOR = "#4a4a4a";

function clearGreyMarks(slot) {
  if (!slot || typeof slot !== "object") return false;
  let changed = false;
  for (const key of ["color_on", "color_off"]) {
    if (slot[key] === SLOT_GREY_COLOR) { delete slot[key]; changed = true; }
  }
  if (changed && slot.disabled === true) delete slot.disabled;
  return changed;
}

const linkIdsOf = (slot) => (Array.isArray(slot?.links) ? slot.links.filter((id) => id != null) : []);

// Plan from the serialized output names: link id -> new origin slot, or
// null for a removed output. Returns null when already in the new layout.
export function planLegacyOutputMigration(nodeTypeName, serializedOutputs) {
  const map = LEGACY_OUTPUT_MAPS[nodeTypeName];
  const names = NEW_OUTPUT_NAMES[nodeTypeName];
  if (!map || !names || !Array.isArray(serializedOutputs)) return null;
  const oldNames = serializedOutputs.map((slot) => String(slot?.name || ""));
  if (oldNames.length === names.length && oldNames.every((name, i) => name === names[i])) {
    return null;
  }
  const isKnownSubset = oldNames.length > 0 &&
    oldNames.every((name) => Object.prototype.hasOwnProperty.call(map, name));
  if (!isKnownSubset &&
      !oldNames.some((name) => name.startsWith("IMAGE_PATH"))) return null;
  const remap = new Map();
  serializedOutputs.forEach((slot) => {
    const name = String(slot?.name || "");
    const target = Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
    for (const id of linkIdsOf(slot)) remap.set(id, target);
  });
  return { remap, names: [...names], aliases: LEGACY_OUTPUT_ALIASES[nodeTypeName] || {} };
}

function graphLinkEntries(graph) {
  const links = graph?.links;
  if (!links) return [];
  if (links instanceof Map) return [...links.values()];
  if (Array.isArray(links)) return links;
  return Object.values(links);
}

function linkIdOf(link) {
  return Array.isArray(link) ? link[0] : link?.id;
}

// Apply a planned migration once graph links exist: remap origin slots by
// link id, drop removed-output links, rebuild the output rows by name.
// Idempotent; safe to call again after configure settles.
export function applyLegacyOutputMigration(node, plan) {
  if (!node || !plan) return false;
  let changed = false;
  for (const link of graphLinkEntries(node.graph)) {
    if (!link || typeof link !== "object") continue;
    const id = linkIdOf(link);
    if (!plan.remap.has(id)) continue;
    const target = plan.remap.get(id);
    if (target == null) {
      try {
        node.graph?.removeLink?.(id);
      } catch (_) {
        // A stale removed-output link must never block workflow restore.
      }
      changed = true;
    } else if (Array.isArray(link)) {
      if (link[2] !== target) { link[2] = target; changed = true; }
    } else if (link.origin_slot !== target) {
      link.origin_slot = target;
      changed = true;
    }
  }
  const current = Array.isArray(node.outputs) ? node.outputs : [];
  for (const slot of current) {
    const alias = plan.aliases?.[String(slot?.name || "")];
    if (alias && !current.some((s) => String(s?.name || "") === alias)) {
      slot.name = alias;
      changed = true;
    }
  }
  const byName = new Map(current.map((slot) => [String(slot?.name || ""), slot]));
  const rebuilt = plan.names.map((name) => {
    const slot = byName.get(name) || { name, type: NEW_OUTPUT_TYPES[name] || "IMAGE", links: [] };
    slot.name = name;
    slot.type = NEW_OUTPUT_TYPES[name] || slot.type || "IMAGE";
    slot.links = linkIdsOf(slot).filter((id) => plan.remap.get(id) != null || !plan.remap.has(id));
    clearGreyMarks(slot);
    return slot;
  });
  if (current.length !== rebuilt.length || current.some((slot, i) => slot !== rebuilt[i])) {
    node.outputs = rebuilt;
    changed = true;
  }
  return changed;
}

// --- Loader output_method-First Widget Migration ---

// output_method moved ahead of directory; serialized widget values are
// positional, so a legacy [directory, include_subfolders, file_types,
// sort_order, output_method, ...] list rotates before the host assigns it.
// The boolean include_subfolders position tells the layouts apart even
// when a directory is literally named "sequence" or "image".
export const LOADER_WIDGET_ORDER = Object.freeze([
  "output_method", "directory", "include_subfolders", "file_types", "sort_order",
]);

export function migrateLoaderWidgetValues(info) {
  const values = info?.widgets_values;
  if (!Array.isArray(values) || values.length < 5) return false;
  const methods = ["sequence", "image", "ref_video"];
  const isLegacy = typeof values[1] === "boolean" &&
    typeof values[2] !== "boolean" && methods.includes(values[4]);
  if (!isLegacy) return false;
  info.widgets_values = [values[4], values[0], values[1], values[2], values[3],
    ...values.slice(5)];
  return true;
}

// Serialized input rows may still list directory first; rebuild them in
// the new order by name, remapping any converted-widget link target slots.
export function reorderLoaderInputs(node) {
  const current = Array.isArray(node?.inputs) ? node.inputs : [];
  const named = LOADER_WIDGET_ORDER
    .map((name) => current.find((input) => input?.name === name))
    .filter(Boolean);
  if (named.length < 2) return false;
  const rest = current.filter((input) => !named.includes(input));
  const rebuilt = [...named, ...rest];
  if (current.every((input, i) => input === rebuilt[i])) return false;
  node.inputs = rebuilt;
  for (const link of graphLinkEntries(node.graph)) {
    if (!link || typeof link !== "object") continue;
    const targetNode = Array.isArray(link) ? link[3] : link.target_id;
    if (String(targetNode) !== String(node.id)) continue;
    const oldSlot = Array.isArray(link) ? link[4] : link.target_slot;
    const input = current[oldSlot];
    if (!input || !named.includes(input)) continue;
    const newSlot = rebuilt.indexOf(input);
    if (Array.isArray(link)) link[4] = newSlot;
    else link.target_slot = newSlot;
  }
  return true;
}

// image_path input was renamed directory in place; the link and slot index
// stay exactly where they were.
export function renameLegacyDirectoryInput(node) {
  if (!node || !Array.isArray(node.inputs)) return false;
  if (node.inputs.some((input) => input?.name === "directory")) return false;
  const legacy = node.inputs.find((input) => input?.name === "image_path");
  if (!legacy) return false;
  legacy.name = "directory";
  legacy.label = "directory";
  return true;
}

// --- Queuer Frame Slot Input Migration ---

// Legacy migration: sequence_image_1/sequence_1/image_1 links move onto
// first_frame, the _2 forms onto last_frame (mixed slot wins, then
// sequence, then image, as the old backend preferred), slots 3-5 drop,
// max_total becomes total, prompt_sequence becomes prompts.
const LEGACY_QUEUER_INPUT_RE = /^(?:sequence_image|image|sequence)_([1-5])$/;
const NEW_QUEUER_SOCKETS = Object.freeze([
  "first_frame", "last_frame", "ref_video", "prompts", "total",
]);

export function planLegacyQueuerInputMigration(serializedInputs) {
  if (!Array.isArray(serializedInputs)) return null;
  const legacy = serializedInputs.filter((input) =>
    LEGACY_QUEUER_INPUT_RE.test(String(input?.name || "")) ||
    input?.name === "max_total" || input?.name === "prompt_sequence");
  const socketOrder = serializedInputs
    .map((input) => String(input?.name || ""))
    .filter((name) => NEW_QUEUER_SOCKETS.includes(name));
  const socketsOrdered = socketOrder.length === NEW_QUEUER_SOCKETS.length &&
    socketOrder.every((name, i) => name === NEW_QUEUER_SOCKETS[i]);
  if (legacy.length === 0 && socketsOrdered) return null;
  if (legacy.length === 0 && socketOrder.length === 0) return null;
  const slotLinks = [null, null];
  const dropped = [];
  const claim = (index, link) => {
    if (link == null) return;
    if (index > 1) { dropped.push(link); return; }
    if (slotLinks[index] == null) slotLinks[index] = link;
    else dropped.push(link);
  };
  // Current rows first, then legacy forms in old-backend priority order.
  for (const name of ["first_frame", "last_frame"]) {
    const input = serializedInputs.find((i) => i?.name === name);
    claim(name === "first_frame" ? 0 : 1, input?.link ?? null);
  }
  for (const kind of ["sequence_image", "sequence", "image"]) {
    for (const input of legacy) {
      const match = LEGACY_QUEUER_INPUT_RE.exec(String(input?.name || ""));
      if (!match || !String(input.name).startsWith(`${kind}_`)) continue;
      if (kind === "sequence" && String(input.name).startsWith("sequence_image_")) continue;
      claim(Number(match[1]) - 1, input.link ?? null);
    }
  }
  const refInput = serializedInputs.find((input) => input?.name === "ref_video");
  const totalInput = serializedInputs.find((input) => input?.name === "total") ||
    legacy.find((input) => input?.name === "max_total");
  const promptsInput = serializedInputs.find((input) => input?.name === "prompts");
  const legacyPromptInput = serializedInputs.find((input) => input?.name === "prompt_sequence");
  const promptInput = promptsInput?.link != null ? promptsInput : (legacyPromptInput || promptsInput);
  if (promptsInput?.link != null && legacyPromptInput?.link != null &&
      legacyPromptInput.link !== promptsInput.link) {
    dropped.push(legacyPromptInput.link);
  }
  return { slotLinks, refLink: refInput?.link ?? null, totalLink: totalInput?.link ?? null, promptLink: promptInput?.link ?? null, dropped };
}

export function applyLegacyQueuerInputMigration(node, plan) {
  if (!node || !plan) return false;
  let changed = false;
  for (const id of plan.dropped) {
    const stillThere = graphLinkEntries(node.graph).some((link) => linkIdOf(link) === id);
    if (!stillThere) continue;
    try {
      node.graph?.removeLink?.(id);
      changed = true;
    } catch (_) {
      // A stale dropped-slot link must never block workflow restore.
    }
  }
  // Widget inputs keep their rows and order; only the socket rows rebuild.
  const current = Array.isArray(node.inputs) ? node.inputs : [];
  const kept = current.filter((input) =>
    !LEGACY_QUEUER_INPUT_RE.test(String(input?.name || "")) &&
    input?.name !== "max_total" &&
    input?.name !== "prompt_sequence" &&
    !NEW_QUEUER_SOCKETS.includes(input?.name));
  const sockets = NEW_QUEUER_SOCKETS.map((name, i) => {
    const existing = current.find((input) => input?.name === name) || {};
    return {
      ...existing,
      name,
      type: name === "total" ? "INT" : name === "prompts" ? "STRING" : "*",
      link: name === "total" ? plan.totalLink
        : name === "prompts" ? (plan.promptLink ?? existing.link ?? null)
        : name === "ref_video" ? (plan.refLink ?? existing.link ?? null)
        : plan.slotLinks[i],
      label: name,
      localized_name: name,
    };
  });
  for (const socket of sockets) clearGreyMarks(socket);
  const rebuilt = [...kept, ...sockets];
  if (current.length !== rebuilt.length ||
      current.some((input, i) => input?.name !== rebuilt[i]?.name || input?.link !== rebuilt[i]?.link)) {
    node.inputs = rebuilt;
    changed = true;
  }
  // Point each moved link at its new target row.
  const targetIndex = new Map(sockets.map((socket, i) => [socket.link, kept.length + i]));
  for (const link of graphLinkEntries(node.graph)) {
    if (!link || typeof link !== "object") continue;
    const id = linkIdOf(link);
    if (!targetIndex.has(id) || id == null) continue;
    const target = targetIndex.get(id);
    if (Array.isArray(link)) {
      if (link[4] !== target) { link[4] = target; changed = true; }
    } else if (link.target_slot !== target) {
      link.target_slot = target;
      changed = true;
    }
  }
  // A converted max_total widget renames in place; its value is untouched.
  const widgets = Array.isArray(node.widgets) ? node.widgets : [];
  const legacyWidget = widgets.find((w) => w?.name === "max_total");
  if (legacyWidget && !widgets.some((w) => w?.name === "total")) {
    legacyWidget.name = "total";
    if (legacyWidget.label === "max_total") legacyWidget.label = "total";
    changed = true;
  }
  // Old workflows have no last_frame_mode value; the appended widget may
  // have absorbed the dombox placeholder, so restore the none default.
  const modeWidget = widgets.find((w) => w?.name === "last_frame_mode");
  if (modeWidget && !["none", "next", "chained", "slot"].includes(modeWidget.value)) {
    modeWidget.value = "none";
    changed = true;
  }
  return changed;
}

// --- Viewer/Saver VIDEO Input Migration ---

// VIDEO socket rows in display order; legacy image_a/image_b rename by
// name onto video_a/video_b (IMAGE link kept, socket type becomes VIDEO),
// Saver gains a video row ahead of images/audio/directory/index. Widget
// rows keep their values; only socket order and link targets move.
export const VIDEO_IO_INPUTS = Object.freeze({
  VideoSeqViewer: Object.freeze([
    ["video_a", "VIDEO"], ["video_b", "VIDEO"], ["audio", "AUDIO"],
    ["directory", "STRING"],
  ]),
  VideoSeqSaver: Object.freeze([
    ["video", "VIDEO"], ["images", "IMAGE"], ["audio", "AUDIO"],
    ["directory", "STRING"], ["index", "INT"],
  ]),
});
const VIDEO_IO_ALIASES = Object.freeze({
  VideoSeqViewer: Object.freeze({ image_a: "video_a", image_b: "video_b" }),
  VideoSeqSaver: Object.freeze({}),
});

export function planVideoIoInputMigration(nodeTypeName, serializedInputs) {
  const sockets = VIDEO_IO_INPUTS[nodeTypeName];
  if (!sockets || !Array.isArray(serializedInputs)) return null;
  const aliases = VIDEO_IO_ALIASES[nodeTypeName] || {};
  const names = serializedInputs.map((input) =>
    aliases[String(input?.name || "")] || String(input?.name || ""));
  const head = names.slice(0, sockets.length);
  const settled = sockets.every(([name], i) => head[i] === name) &&
    sockets.every(([name, type]) =>
      serializedInputs.find((input) =>
        (aliases[String(input?.name || "")] || input?.name) === name)?.type === type) &&
    !serializedInputs.some((input) => aliases[String(input?.name || "")]);
  return settled ? null : { sockets, aliases };
}

export function applyVideoIoInputMigration(node, nodeTypeName, plan) {
  if (!node || !plan || !Array.isArray(node.inputs)) return false;
  const { sockets, aliases } = plan;
  const socketNames = new Set(sockets.map(([name]) => name));
  const byName = new Map();
  for (const input of node.inputs) {
    const name = aliases[String(input?.name || "")] || String(input?.name || "");
    if (socketNames.has(name) && !byName.has(name)) byName.set(name, input);
  }
  const rows = sockets.map(([name, type]) => {
    const row = byName.get(name) || { name, type, link: null };
    row.name = name;
    row.type = type;
    row.label = name;
    row.localized_name = name;
    if (row.link === undefined) row.link = null;
    clearGreyMarks(row);
    return row;
  });
  const rest = node.inputs.filter((input) => {
    const name = aliases[String(input?.name || "")] || String(input?.name || "");
    return !socketNames.has(name);
  });
  const rebuilt = [...rows, ...rest];
  const changed = node.inputs.length !== rebuilt.length ||
    node.inputs.some((input, i) => input !== rebuilt[i]);
  node.inputs = rebuilt;
  // Point each kept link at its row's new target slot.
  const targetIndex = new Map();
  rebuilt.forEach((input, i) => {
    if (input?.link != null) targetIndex.set(input.link, i);
  });
  for (const link of graphLinkEntries(node.graph)) {
    if (!link || typeof link !== "object") continue;
    const id = linkIdOf(link);
    if (id == null || !targetIndex.has(id)) continue;
    const targetNode = Array.isArray(link) ? link[3] : link.target_id;
    if (String(targetNode) !== String(node.id)) continue;
    const target = targetIndex.get(id);
    if (Array.isArray(link)) link[4] = target;
    else link.target_slot = target;
  }
  return changed;
}


// --- Queuer Widget Order Migration ---

// last_frame_mode sits below delay_sec, model_preset below it: index,
// delay_sec, last_frame_mode, model_preset, uniform_max_side,
// target_max_side, proportional_only. Legacy workflows carry anchor_every in
// the preset slot (number > 0 = anchoring on, reads as minimax; 0 =
// generic); older ones have neither (insert generic); the oldest
// appended mode after proportional_only. Values map by name
// onto the new order before the host assigns them.
export const QUEUER_WIDGET_ORDER = Object.freeze([
  "index", "delay_sec", "last_frame_mode", "model_preset",
  "uniform_max_side", "target_max_side", "proportional_only",
]);
const QUEUER_MODES = ["none", "next", "chained", "slot"];
export const MODEL_PRESETS = Object.freeze(["generic", "minimax"]);
// Pre-release preset spellings migrate on load (wan = generic).
const MODEL_PRESET_ALIASES = {
  minimax_h3: "minimax", wan: "generic", wan_2_2: "generic",
};

export function migrateQueuerWidgetValues(info) {
  const values = info?.widgets_values;
  if (!Array.isArray(values) || values.length < 2) return false;
  if (typeof values[0] !== "number" || typeof values[1] !== "number") return false;
  const named = info?.widgets_values_named;
  const syncNamed = (mode, preset = "generic") => {
    if (named && typeof named === "object") {
      named.last_frame_mode = mode;
      named.model_preset = preset;
      delete named.anchor_every;
    }
  };
  const sizingAt = (i) => typeof values[i] === "boolean" &&
    typeof values[i + 1] === "number" && typeof values[i + 2] === "boolean";
  // Already current: mode, preset string, sizing widgets.
  // Pre-release spellings rewrite to the current names.
  if (QUEUER_MODES.includes(values[2]) &&
      (MODEL_PRESETS.includes(values[3]) || values[3] in MODEL_PRESET_ALIASES) &&
      sizingAt(4)) {
    const preset = MODEL_PRESET_ALIASES[values[3]] || values[3];
    if (preset === values[3]) {
      syncNamed(values[2], preset);
      return false;
    }
    info.widgets_values = [values[0], values[1], values[2], preset,
      ...values.slice(4)];
    syncNamed(values[2], preset);
    return true;
  }
  // Legacy anchor_every number in the preset slot.
  if (QUEUER_MODES.includes(values[2]) && typeof values[3] === "number" &&
      sizingAt(4)) {
    const preset = values[3] > 0 ? "minimax" : "generic";
    info.widgets_values = [values[0], values[1], values[2], preset,
      ...values.slice(4)];
    syncNamed(values[2], preset);
    return true;
  }
  // Legacy mode string at 2, sizing behind it, no anchor/preset.
  if (QUEUER_MODES.includes(values[2]) && sizingAt(3)) {
    info.widgets_values = [
      values[0], values[1], values[2], "generic", values[3], values[4],
      values[5], ...values.slice(6),
    ];
    syncNamed(values[2]);
    return true;
  }
  let mode = "none";
  let uniform = false;
  let target = 1024;
  let proportional = true;
  let trailing = [];
  if (typeof values[2] === "boolean") {
    // Oldest layout: index, delay, uniform, target, proportional, mode, ...
    uniform = values[2];
    target = typeof values[3] === "number" ? values[3] : target;
    proportional = typeof values[4] === "boolean" ? values[4] : proportional;
    if (QUEUER_MODES.includes(values[5])) {
      mode = values[5];
      trailing = values.slice(6);
    } else {
      trailing = values.slice(5);
    }
  } else if (QUEUER_MODES.includes(values[2])) {
    // Pre-sizing: index, delay, mode, ...trailing (dombox placeholder).
    mode = values[2];
    trailing = values.slice(3);
  } else {
    // Pre-mode: index, delay, ...trailing.
    trailing = values.slice(2);
  }
  info.widgets_values = [
    values[0], values[1], mode, "generic", uniform, target, proportional,
    ...trailing,
  ];
  syncNamed(mode);
  return true;
}

// --- Timer total_counts Rename ---

// total_images became total_counts; the serialized input row and widget
// rename in place so the link and the manual value ride along untouched.
export function migrateTimerWidgetValues(info) {
  const named = info?.widgets_values_named;
  if (!named || typeof named !== "object" || !("total_images" in named)) {
    return false;
  }
  if (!("total_counts" in named)) named.total_counts = named.total_images;
  delete named.total_images;
  return true;
}

export function renameLegacyTimerInput(node) {
  if (!node) return false;
  let changed = false;
  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  const legacy = inputs.find((input) => input?.name === "total_images");
  const current = inputs.find((input) => input?.name === "total_counts");
  if (legacy && current) {
    if (current.link == null && legacy.link != null) current.link = legacy.link;
    node.inputs = inputs.filter((input) => input !== legacy);
    changed = true;
  } else if (legacy) {
    legacy.name = "total_counts";
    legacy.label = "total_counts";
    legacy.localized_name = "total_counts";
    if (legacy.widget && typeof legacy.widget === "object") {
      legacy.widget.name = "total_counts";
    }
    changed = true;
  }
  for (const widget of Array.isArray(node.widgets) ? node.widgets : []) {
    if (widget?.name === "total_images") {
      widget.name = "total_counts";
      if (widget.label === "total_images") widget.label = "total_counts";
      changed = true;
    }
  }
  return changed;
}

// --- Widget Row Reorder ---

// Serialized widget rows rebuild in backend order by name (missing rows
// insert when a type is known); socket rows keep their relative place and
// link target slots follow their rows. Idempotent.
export function reorderWidgetRows(node, order, types = {}) {
  if (!node || !Array.isArray(node.inputs)) return false;
  const before = node.inputs;
  const byName = new Map();
  for (const input of before) {
    const name = String(input?.name || "");
    if (order.includes(name) && !byName.has(name)) byName.set(name, input);
  }
  const named = [];
  for (const name of order) {
    const row = byName.get(name) || (types[name]
      ? { name, type: types[name], link: null, label: name,
          localized_name: name, widget: { name } }
      : null);
    if (row) named.push(row);
  }
  if (named.length < 2) return false;
  const rest = before.filter((input) => !named.includes(input));
  const firstAt = Math.min(
    ...named.map((row) => before.indexOf(row)).filter((i) => i >= 0),
    rest.length,
  );
  const at = before.slice(0, firstAt)
    .filter((input) => !named.includes(input)).length;
  const rows = [...rest.slice(0, at), ...named, ...rest.slice(at)];
  if (rows.length === before.length &&
      rows.every((input, i) => input === before[i])) return false;
  node.inputs = rows;
  const targetIndex = new Map();
  rows.forEach((input, i) => {
    if (input?.link != null) targetIndex.set(input.link, i);
  });
  for (const link of graphLinkEntries(node.graph)) {
    if (!link || typeof link !== "object") continue;
    const id = linkIdOf(link);
    if (id == null || !targetIndex.has(id)) continue;
    const targetNode = Array.isArray(link) ? link[3] : link.target_id;
    if (String(targetNode) !== String(node.id)) continue;
    const target = targetIndex.get(id);
    if (Array.isArray(link)) link[4] = target;
    else link.target_slot = target;
  }
  return true;
}

// Host widgets follow the same backend order; non-serialized rows
// (dombox, preview, embed editor) keep their relative order behind them.
export function reorderWidgetsByName(node, order) {
  const widgets = node?.widgets;
  if (!Array.isArray(widgets)) return false;
  const named = order
    .map((name) => widgets.find((w) => w?.name === name))
    .filter(Boolean);
  if (named.length < 2) return false;
  const rebuilt = [...named, ...widgets.filter((w) => !named.includes(w))];
  if (widgets.every((w, i) => w === rebuilt[i])) return false;
  node.widgets = rebuilt;
  return true;
}

// Saver DOM rows keep their original place, not behind every parameter:
// Example under filename_template, embed editor before overwrite_mode.
export function placeSaverDomWidgets(node) {
  const widgets = node?.widgets;
  if (!Array.isArray(widgets)) return false;
  const before = [...widgets];
  const move = (name, anchorName, after) => {
    const from = widgets.findIndex((w) => w?.name === name);
    if (from < 0) return;
    const [row] = widgets.splice(from, 1);
    const anchor = widgets.findIndex((w) => w?.name === anchorName);
    if (anchor < 0) { widgets.splice(from, 0, row); return; }
    widgets.splice(after ? anchor + 1 : anchor, 0, row);
  };
  move("vseq_saver_preview", "filename_template", true);
  move("vseq_embed_text_editor", "overwrite_mode", false);
  return widgets.some((w, i) => w !== before[i]);
}

const QUEUER_WIDGET_TYPES = Object.freeze({
  index: "INT", delay_sec: "FLOAT", last_frame_mode: "COMBO",
  model_preset: "COMBO",
  uniform_max_side: "BOOLEAN", target_max_side: "INT",
  proportional_only: "BOOLEAN",
});

export function migrateQueuerInputRows(node) {
  // Pre-release preset row values rewrite to current names in place.
  for (const list of [node?.inputs, node?.widgets]) {
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      if (row?.name === "model_preset" && row.value in MODEL_PRESET_ALIASES) {
        row.value = MODEL_PRESET_ALIASES[row.value];
      }
    }
  }
  // Legacy anchor_every row/widget becomes model_preset in place;
  // a duplicate beside a real preset row drops.
  let renamed = false;
  for (const list of [node?.inputs, node?.widgets]) {
    if (!Array.isArray(list)) continue;
    const legacy = list.find((row) => row?.name === "anchor_every");
    if (!legacy) continue;
    if (list.some((row) => row?.name === "model_preset")) {
      const at = list.indexOf(legacy);
      list.splice(at, 1);
    } else {
      legacy.name = "model_preset";
      if ("label" in legacy) legacy.label = "model_preset";
      if ("localized_name" in legacy) legacy.localized_name = "model_preset";
      if ("type" in legacy) legacy.type = "COMBO";
      if (legacy.widget && typeof legacy.widget === "object") {
        legacy.widget.name = "model_preset";
      }
      if (typeof legacy.value === "number") {
        legacy.value = legacy.value > 0 ? "minimax" : "generic";
      }
    }
    renamed = true;
  }
  const rows = reorderWidgetRows(node, QUEUER_WIDGET_ORDER, QUEUER_WIDGET_TYPES);
  const widgets = reorderWidgetsByName(node, QUEUER_WIDGET_ORDER);
  return renamed || rows || widgets;
}

// --- Saver Widget Order Migration ---

// Current order: directory, index, counter, prefix, suffix,
// filename_template, embed_text, overwrite_mode, audio_mode,
// merge_segments, crf, fps, format, codec, save_workflow (last, always),
// state_json. Older positional layouts map by name onto it:
// encode layout: format, codec, crf, audio_mode, save_workflow, overwrite_mode,
//   embed_text, fps, merge_segments, state_json (after filename_template).
// date layout: date_override, format, codec, crf, audio_mode, save_workflow,
//   overwrite_mode, embed_text, fps, merge_segments, state_json.
// oldest layout: date_override, format, quality, save_workflow,
//   overwrite_mode, embed_text, [model_preset, fps, [merge_segments,]]
//   state_json, ...trailing.
// quality/model_preset/date_override drop, image/original format maps to
// mp4, new encode widgets take defaults (codec auto, crf 18, audio auto).
export const SAVER_WIDGET_ORDER = Object.freeze([
  "directory", "index", "counter", "prefix", "suffix",
  "filename_template", "embed_text", "overwrite_mode", "audio_mode",
  "merge_segments", "crf", "fps", "format", "codec", "save_workflow",
  "state_json",
]);
const LEGACY_PRESETS = ["custom", "wan2.2", "minimax_h3", "ltx", "hunyuan"];
const SAVER_FORMATS = ["mp4", "webm", "mov"];
const SAVER_CODECS = ["auto", "h264", "h265", "av1", "vp9", "prores"];
const SAVER_OVERWRITE = ["unique", "overwrite", "skip"];
const SAVER_AUDIO = ["auto", "off"];

const saverFormat = (value) =>
  SAVER_FORMATS.includes(String(value || "").toLowerCase())
    ? String(value).toLowerCase() : "mp4";

export function migrateSaverWidgetValues(info) {
  const values = info?.widgets_values;
  if (!Array.isArray(values) || values.length < 7) return false;
  const inputNames = Array.isArray(info?.inputs)
    ? info.inputs.map((input) => String(input?.name || ""))
    : [];
  const named = info?.widgets_values_named;
  const hasNamed = named && typeof named === "object";
  const namedLegacy = hasNamed &&
    ("quality" in named || "model_preset" in named ||
     (typeof named.format === "string" &&
      !SAVER_FORMATS.includes(named.format.toLowerCase())));
  const namedHasDate = hasNamed && "date_override" in named;
  if (hasNamed) {
    delete named.quality;
    delete named.model_preset;
    delete named.date_override;
    if (typeof named.format !== "string" ||
        !SAVER_FORMATS.includes(named.format.toLowerCase())) {
      named.format = "mp4";
    }
    if (!("embed_text" in named)) named.embed_text = "";
    if (!("overwrite_mode" in named)) named.overwrite_mode = "unique";
    if (!("audio_mode" in named)) named.audio_mode = "auto";
    if (!("merge_segments" in named)) named.merge_segments = false;
    if (!("crf" in named)) named.crf = 18;
    if (!("fps" in named)) named.fps = 0;
    if (!("codec" in named)) named.codec = "auto";
    if (!("save_workflow" in named)) named.save_workflow = false;
  }
  // Already-current positional shape wins over stale input/named rows,
  // so re-running on the same info object never remaps a second time.
  // Signature: overwrite/audio enums, merge bool, crf/fps numbers,
  // format/codec, save_workflow bool (embed_text itself is free text).
  const positionalCurrent =
    SAVER_OVERWRITE.includes(values[7]) && SAVER_AUDIO.includes(values[8]) &&
    typeof values[9] === "boolean" && typeof values[10] === "number" &&
    typeof values[11] === "number" &&
    SAVER_FORMATS.includes(String(values[12] || "").toLowerCase()) &&
    SAVER_CODECS.includes(values[13]) && typeof values[14] === "boolean";
  if (positionalCurrent) return false;

  const params = {
    directory: values[0], index: values[1], counter: values[2],
    prefix: values[3], suffix: values[4], filename_template: values[5],
    embed_text: "", overwrite_mode: "unique", audio_mode: "auto",
    merge_segments: false, crf: 18, fps: 0, format: "mp4", codec: "auto",
    save_workflow: false, state_json: "",
  };
  let trailing = [];
  const isEncodeLayout =
    SAVER_FORMATS.includes(String(values[6] || "").toLowerCase()) &&
    SAVER_CODECS.includes(values[7]) && typeof values[8] === "number";
  const isPreEncode = namedLegacy || inputNames.includes("quality") ||
    inputNames.includes("model_preset") ||
    (typeof values[8] === "number" && typeof values[9] === "boolean" &&
     !isEncodeLayout);
  const hasDateSlot = isPreEncode || namedHasDate ||
    inputNames.includes("date_override") ||
    (typeof values[8] === "string" && SAVER_CODECS.includes(values[8]));

  if (isEncodeLayout && !hasDateSlot) {
    params.format = saverFormat(values[6]);
    params.codec = values[7];
    params.crf = values[8];
    params.audio_mode = SAVER_AUDIO.includes(values[9]) ? values[9] : "auto";
    params.save_workflow = typeof values[10] === "boolean" ? values[10] : false;
    params.overwrite_mode =
      SAVER_OVERWRITE.includes(values[11]) ? values[11] : "unique";
    params.embed_text = typeof values[12] === "string" ? values[12] : "";
    params.fps = typeof values[13] === "number" ? values[13] : 0;
    params.merge_segments =
      typeof values[14] === "boolean" ? values[14] : false;
    params.state_json = typeof values[15] === "string" ? values[15] : "";
    trailing = values.slice(16);
  } else if (hasDateSlot && !isPreEncode) {
    // Date layout: drop only the date_override slot, map the rest by name.
    params.format = saverFormat(values[7]);
    params.codec = SAVER_CODECS.includes(values[8]) ? values[8] : "auto";
    params.crf = typeof values[9] === "number" ? values[9] : 18;
    params.audio_mode = SAVER_AUDIO.includes(values[10]) ? values[10] : "auto";
    params.save_workflow = typeof values[11] === "boolean" ? values[11] : false;
    params.overwrite_mode =
      SAVER_OVERWRITE.includes(values[12]) ? values[12] : "unique";
    params.embed_text = typeof values[13] === "string" ? values[13] : "";
    params.fps = typeof values[14] === "number" ? values[14] : 0;
    params.merge_segments =
      typeof values[15] === "boolean" ? values[15] : false;
    params.state_json = typeof values[16] === "string" ? values[16] : "";
    trailing = values.slice(17);
  } else if (isPreEncode) {
    params.format = saverFormat(values[7]);
    params.save_workflow = typeof values[9] === "boolean" ? values[9] : false;
    params.overwrite_mode =
      SAVER_OVERWRITE.includes(values[10]) ? values[10] : "unique";
    params.embed_text = typeof values[11] === "string" ? values[11] : "";
    if (LEGACY_PRESETS.includes(values[12])) {
      params.fps = typeof values[13] === "number" ? values[13] : 0;
      if (typeof values[14] === "boolean") {
        params.merge_segments = values[14];
        params.state_json = typeof values[15] === "string" ? values[15] : "";
        trailing = values.slice(16);
      } else {
        params.state_json = typeof values[14] === "string" ? values[14] : "";
        trailing = values.slice(15);
      }
    } else {
      params.state_json = typeof values[12] === "string" ? values[12] : "";
      trailing = values.slice(13);
    }
  } else if (hasNamed && SAVER_WIDGET_ORDER.some((name) => name in named)) {
    // Unknown positional shape but named values exist: map by name.
    for (const name of SAVER_WIDGET_ORDER) {
      if (name in named) params[name] = named[name];
    }
    params.format = saverFormat(params.format);
    trailing = values.slice(SAVER_WIDGET_ORDER.length);
  } else {
    // Current-ish layout with a stray legacy format value only.
    if (typeof values[12] === "string" &&
        !SAVER_FORMATS.includes(values[12].toLowerCase()) &&
        SAVER_OVERWRITE.includes(values[7])) {
      values[12] = "mp4";
      return true;
    }
    return false;
  }
  info.widgets_values = [
    ...SAVER_WIDGET_ORDER.map((name) => params[name]), ...trailing,
  ];
  return true;
}

// Serialized widget rows: drop quality/model_preset/date_override, then
// rebuild in current order by name. Link target slots follow their rows.
const SAVER_WIDGET_TYPES = Object.freeze({
  counter: "INT", prefix: "STRING", suffix: "STRING",
  filename_template: "STRING", embed_text: "STRING",
  overwrite_mode: "COMBO", audio_mode: "COMBO", merge_segments: "BOOLEAN",
  crf: "INT", fps: "FLOAT", format: "COMBO", codec: "COMBO",
  save_workflow: "BOOLEAN", state_json: "STRING",
});

export function migrateSaverInputRows(node) {
  if (!node || !Array.isArray(node.inputs)) return false;
  let changed = false;
  const kept = node.inputs.filter((input) =>
    input?.name !== "quality" && input?.name !== "model_preset" &&
    input?.name !== "date_override");
  if (kept.length !== node.inputs.length) {
    node.inputs = kept;
    changed = true;
  }
  changed = reorderWidgetRows(node, SAVER_WIDGET_ORDER, SAVER_WIDGET_TYPES) ||
    changed;
  changed = reorderWidgetsByName(node, SAVER_WIDGET_ORDER) || changed;
  changed = placeSaverDomWidgets(node) || changed;
  return changed;
}

// Configure-time entry: plan from serialized info, apply now and once more
// after the host finishes rebinding graph links. Every step is idempotent.
export function migrateLegacyInterface(node, nodeTypeName, info) {
  const applyAll = () => {
    renameLegacyDirectoryInput(node);
    if (nodeTypeName === "VideoSeqLoader") {
      reorderLoaderInputs(node);
      // chain_mode moved to the Queuer as last_frame_mode=chained.
      if (Array.isArray(node.inputs)) {
        node.inputs = node.inputs.filter((input) => input?.name !== "chain_mode");
      }
      if (Array.isArray(node.widgets)) {
        node.widgets = node.widgets.filter((w) => w?.name !== "chain_mode");
      }
    }
    if (nodeTypeName === "VideoSeqTimer") renameLegacyTimerInput(node);
    if (nodeTypeName === "VideoSeqQueuer") {
      const inputPlan = planLegacyQueuerInputMigration(info?.inputs) ||
        planLegacyQueuerInputMigration(node?.inputs);
      if (inputPlan) applyLegacyQueuerInputMigration(node, inputPlan);
      migrateQueuerInputRows(node);
      applyQueuerSlotLabels(node);
      for (const input of Array.isArray(node?.inputs) ? node.inputs : []) {
        if (NEW_QUEUER_SOCKETS.includes(String(input?.name || ""))) clearGreyMarks(input);
      }
    }
    if (nodeTypeName === "VideoSeqSaver") migrateSaverInputRows(node);
    if (VIDEO_IO_INPUTS[nodeTypeName]) {
      const ioPlan = planVideoIoInputMigration(nodeTypeName, info?.inputs) ||
        planVideoIoInputMigration(nodeTypeName, node?.inputs);
      if (ioPlan) applyVideoIoInputMigration(node, nodeTypeName, ioPlan);
    }
    const plan = planLegacyOutputMigration(nodeTypeName, info?.outputs);
    if (plan) applyLegacyOutputMigration(node, plan);
    return plan;
  };
  const plan = applyAll();
  const retry = () => {
    if (!node._vseqDisposed) {
      applyAll();
      node.graph?.setDirtyCanvas?.(true, true);
    }
  };
  if (typeof queueMicrotask === "function") queueMicrotask(retry);
  if (typeof setTimeout === "function") setTimeout(retry, 0);
  return plan;
}
