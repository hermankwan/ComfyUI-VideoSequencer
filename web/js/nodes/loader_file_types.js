// © 2027 Herman Kwan | Released under the MIT License
// web/js/nodes/loader_file_types.js
// Pure file_types family rules: dropdown options filtered by output_method.
// @layer engine
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

export const IMAGE_FILE_TYPE_KEYS = Object.freeze(
  ["all", "png", "jpg", "webp", "bmp", "gif", "tiff"]);
export const VIDEO_FILE_TYPE_KEYS = Object.freeze(
  ["video", "mp4", "mov", "webm", "mkv", "avi"]);

// file_types is derived from output_method: ref_video scans video formats,
// sequence/image scan image formats; same-family choices are kept.
export function syncedFileTypes(outputMethod, fileTypes) {
  const current = String(fileTypes || "").toLowerCase();
  if (String(outputMethod || "").toLowerCase() === "ref_video") {
    return VIDEO_FILE_TYPE_KEYS.includes(current) ? current : "video";
  }
  return IMAGE_FILE_TYPE_KEYS.includes(current) ? current : "all";
}

// Dropdown options for one method: image keys or video keys, never mixed.
export function fileTypeKeysForMethod(outputMethod) {
  return String(outputMethod || "").toLowerCase() === "ref_video"
    ? [...VIDEO_FILE_TYPE_KEYS] : [...IMAGE_FILE_TYPE_KEYS];
}

// Filter the file_types dropdown to the method family and normalize a
// stored cross-family value to the family default (ref_video -> video,
// back -> all). Same-family choices are kept.
export function syncFileTypesWidget(node) {
  const widgets = Array.isArray(node?.widgets) ? node.widgets : [];
  const method = widgets.find((w) => w?.name === "output_method")?.value;
  const widget = widgets.find((w) => w?.name === "file_types");
  if (!widget) return syncedFileTypes(method, "");
  widget.options = { ...(widget.options || {}), values: fileTypeKeysForMethod(method) };
  widget.value = syncedFileTypes(method, widget.value);
  return widget.value;
}
