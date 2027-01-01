// © 2027 Herman Kwan | Released under the MIT License
// web/js/core/legacy.js
// Legacy migration helpers: old properties, browser keys, graph extra, upload scopes.
// @layer core
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

// --- Legacy Browser Storage Keys ---

// Single-slot unsaved identity and per-node complete-state copies are never read again.
export const LEGACY_STORAGE_EXACT_KEYS = Object.freeze([
  "vseq_active_unsaved_wf_uid_v1",
  "vseq_tab_unsaved_wf_uid_v1",
]);

export const LEGACY_STORAGE_PREFIXES = Object.freeze([
  "vseq_full_snapshot_v1:",
  "vseq_viewer_state_v3:",
  "vseq_saver_snap_v1:",
  "vseq_saver_restart_v1:",
  "vseq_saver_fields_v1:",
  "vseq_timer_state_v2:",
  "wf:",
]);

export function isLegacyStorageKey(key) {
  const text = String(key || "");
  if (!text) return false;
  if (LEGACY_STORAGE_EXACT_KEYS.includes(text)) return true;
  // The wf: prefix only ever held legacy Timer state keyed by numeric node id.
  return LEGACY_STORAGE_PREFIXES.some(
    (prefix) => text.startsWith(prefix) && (prefix !== "wf:" || text.includes(":timer:")),
  );
}

// Removes only known legacy keys; unknown keys and current keys stay untouched.
export function purgeLegacyStorage(stores) {
  const removed = [];
  for (const store of stores || []) {
    if (!store || typeof store.key !== "function") continue;
    try {
      const keys = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key && isLegacyStorageKey(key)) keys.push(key);
      }
      for (const key of keys) {
        store.removeItem(key);
        removed.push(key);
      }
    } catch (_) {}
  }
  return removed;
}

// --- Legacy Loader Properties ---

export const LEGACY_LOADER_PROPERTY_KEYS = Object.freeze([
  "vseq_loader_sequence",
  "vseq_pending_clear_sequence",
  "vseq_uploaded_files",
]);

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// Captures the legacy complete list once, then removes it so sharing carries no list.
export function captureLegacyLoaderProperties(node) {
  const empty = { sequence: null, pending: null, uploadedFiles: [], removedKeys: [] };
  const props = plainObject(node?.properties);
  if (!props) return empty;
  const sequence = plainObject(props.vseq_loader_sequence);
  const pending = plainObject(props.vseq_pending_clear_sequence);
  const uploadedFiles = Array.isArray(props.vseq_uploaded_files)
    ? props.vseq_uploaded_files.filter((f) => typeof f === "string" && f.trim())
    : [];
  const removedKeys = [];
  for (const key of LEGACY_LOADER_PROPERTY_KEYS) {
    if (key in props) {
      delete props[key];
      removedKeys.push(key);
    }
  }
  return { sequence, pending, uploadedFiles, removedKeys };
}

// --- Legacy Graph Extra ---

const SAVED_VIEW_KEY = "vseq_saved_view_state_v1";
const SAVED_VIEW_SECTIONS = Object.freeze(["queuer", "loader", "viewer", "saver", "timer"]);

// Prunes malformed legacy extra in place; valid light view state is kept as-is.
export function pruneLegacyGraphExtra(extra) {
  const removed = [];
  if (!plainObject(extra)) return removed;
  if ("vseq_workflow_checksum" in extra) {
    delete extra.vseq_workflow_checksum;
    removed.push("vseq_workflow_checksum");
  }
  const savedView = extra[SAVED_VIEW_KEY];
  if (savedView !== undefined && !plainObject(savedView)) {
    delete extra[SAVED_VIEW_KEY];
    removed.push(SAVED_VIEW_KEY);
    return removed;
  }
  if (plainObject(savedView)) {
    for (const [section, bucket] of Object.entries(savedView)) {
      if (!SAVED_VIEW_SECTIONS.includes(section) || !plainObject(bucket)) {
        delete savedView[section];
        removed.push(`${SAVED_VIEW_KEY}.${section}`);
        continue;
      }
      for (const [nodeTag, entry] of Object.entries(bucket)) {
        if (!plainObject(entry)) {
          delete bucket[nodeTag];
          removed.push(`${SAVED_VIEW_KEY}.${section}.${nodeTag}`);
        }
      }
    }
    if (Object.keys(savedView).length === 0) {
      delete extra[SAVED_VIEW_KEY];
      removed.push(SAVED_VIEW_KEY);
    }
  }
  return removed;
}

// --- Legacy Upload Scope ---

// Legacy uploads live under input/vseq/n<digit id>/ and may belong to another workflow.
export function legacyUploadScope(rawPath) {
  const parts = String(rawPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (parts[i] === "vseq" && /^n\d+$/.test(parts[i + 1])) {
      return {
        legacy: true,
        nodeId: parts[i + 1].slice(1),
        sourceFolder: parts[i + 2] || "",
      };
    }
  }
  return null;
}

export function sequenceUsesLegacyUpload(sequence) {
  if (!plainObject(sequence)) return null;
  const candidates = [
    sequence.directory,
    ...(Array.isArray(sequence.files) ? sequence.files : []),
    ...(Array.isArray(sequence.uploadedFiles) ? sequence.uploadedFiles : []),
    ...(Array.isArray(sequence.uploaded_files) ? sequence.uploaded_files : []),
    ...(Array.isArray(sequence.items)
      ? sequence.items.map((item) =>
          typeof item === "string" ? item : item?.path || item?.fullPath || "",
        )
      : []),
  ];
  for (const candidate of candidates) {
    const hit = legacyUploadScope(candidate);
    if (hit) return hit;
  }
  return null;
}
