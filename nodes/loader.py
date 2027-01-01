# © 2027 Herman Kwan | Released under the MIT License
# nodes/loader.py
# Image/video sequence scanner and prompt provider node for VideoSequencer.
# @layer backend
# @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

from __future__ import annotations

import hashlib
import json
import os
import unicodedata
from typing import Any

import torch

from ..modules.image_processor import ImageLoader, ImageScanner, ImageSorter
from ..modules.models import FILE_TYPE_MAP, SORT_ORDERS, synced_file_types
from ..modules.path_registry import register_sources
from ..modules.prompt_sequence import encode_prompt_sequence, scan_prompt_directory
from ..utils.helpers import normalize_dir

OUTPUT_METHODS = ("image", "sequence", "ref_video")
RESOLUTION_MISMATCH_TEXT = (
    "Resolution mismatch detected. Use SEQUENCE instead or resize before loading."
)

# --- Path & Sequence Helpers ---


def _empty_image() -> torch.Tensor:
    return torch.zeros((1, 64, 64, 3), dtype=torch.float32)


def _ensure_batch_tensor(tensor: torch.Tensor) -> torch.Tensor:
    if tensor.ndim == 3:
        return tensor.unsqueeze(0)
    return tensor


def _normalize_str_path(raw: str) -> str:
    s = str(raw or "").strip()
    if len(s) >= 2 and (
        (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'"))
    ):
        s = s[1:-1].strip()
    return unicodedata.normalize("NFC", s)


def _is_hidden_or_macos_meta(name_or_path: str) -> bool:
    clean = _normalize_str_path(name_or_path).replace("\\", "/")
    if not clean:
        return False
    parts = [p for p in clean.split("/") if p and p not in (".", "..")]
    return any(
        part == ".DS_Store" or part.startswith("._") or part == "__MACOSX"
        for part in parts
    )


def _has_resolution_mismatch(items: list[dict[str, Any]]) -> bool:
    dims: set[tuple[int, int]] = set()
    for entry in items:
        w = entry.get("width")
        h = entry.get("height")
        if isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0:
            dims.add((w, h))
            if len(dims) > 1:
                return True
    return False


def _build_sequence_signature(items: list[dict[str, Any]]) -> str:
    """Hash ordered relative paths plus sizes so a moved directory keeps its signature."""
    lines = []
    for entry in items:
        rel = str(entry.get("rel") or entry.get("filename") or "").replace("\\", "/")
        size = entry.get("size_bytes")
        lines.append(f"{rel}:{size if isinstance(size, int) else ''}")
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest() if lines else ""


def _consumed_output_slots(prompt: Any, unique_id: Any) -> set[int]:
    """Collect this node's output slots consumed by links in the hidden PROMPT graph."""
    consumed: set[int] = set()
    if not isinstance(prompt, dict) or unique_id is None:
        return consumed
    own_id = str(unique_id)
    for node in prompt.values():
        inputs = node.get("inputs") if isinstance(node, dict) else None
        if not isinstance(inputs, dict):
            continue
        for value in inputs.values():
            if (
                isinstance(value, (list, tuple))
                and len(value) == 2
                and str(value[0]) == own_id
                and isinstance(value[1], int)
            ):
                consumed.add(value[1])
    return consumed


# Output slots: IMAGE 0, SEQUENCE 1, REF_VIDEO 2, DIRECTORY 3, PROMPTS 4, TOTAL 5.
# IMAGE/SEQUENCE/REF_VIDEO are mutually exclusive by output_method.
_METHOD_OUTPUT = {"image": 0, "sequence": 1, "ref_video": 2}
_OUTPUT_NAME = {0: "IMAGE", 1: "SEQUENCE", 2: "REF_VIDEO"}


def _directory_output(image_dir: str, prompt_dir: str, prompt_items: list, image_items: list) -> str:
    """DIRECTORY names the reference folder, or the prompt folder in pure txt2img.

    With no image items and a prompt sequence loaded, the prompt folder is
    the source folder for Viewer/Saver. A folder literally named ``prompts``
    is the shared root, not a project, so it yields no directory value.
    """
    if image_items or not prompt_items or not prompt_dir:
        return image_dir
    prompt_out = unicodedata.normalize("NFC", prompt_dir.replace("\\", "/")).rstrip("/")
    leaf = prompt_out.rsplit("/", 1)[-1] if prompt_out else ""
    return "" if leaf.casefold() == "prompts" else prompt_out


def _validate_output_method(method: str, prompt: Any, unique_id: Any) -> None:
    """Reject wiring that consumes an inactive output for the selected method.

    Switching output_method never disconnects an existing link; running
    with a consumed inactive output fails loudly instead of feeding a
    placeholder. PROMPTS is always active alongside any method.
    """
    consumed = _consumed_output_slots(prompt, unique_id)
    active = _METHOD_OUTPUT.get(method, 0)
    for slot, name in _OUTPUT_NAME.items():
        if slot != active and slot in consumed:
            raise ValueError(
                f"VideoSeq Loader output_method is '{method}' but its {name} output "
                f"is connected; {name} is inactive in {method} mode. Disconnect "
                f"{name}, or switch output_method to "
                f"'{[m for m, s in _METHOD_OUTPUT.items() if s == slot][0]}'."
            )


def encode_ref_video_sequence(items: list[dict[str, Any]]) -> str:
    """REF_VIDEO payload: JSON manifest the Queuer steps through.

    The Queuer REF_VIDEO output is the single current video path string;
    this Loader output carries the whole ordered list plus metadata.
    """
    return json.dumps(
        {"kind": "ref_video_sequence", "version": 1, "items": items},
        ensure_ascii=False,
    )


def build_sequence_items(
    normalized_dir: str,
    sorted_files: list[Any],
    source_type: str = "local_path",
) -> list[dict[str, Any]]:
    """Build structured per-item metadata records for a single sequence."""
    items: list[dict[str, Any]] = []
    for file_item in sorted_files:
        raw_path = getattr(file_item, "path", str(file_item))
        if _is_hidden_or_macos_meta(raw_path):
            continue
        abs_path = os.path.abspath(os.path.expanduser(_normalize_str_path(str(raw_path))))
        norm_path = unicodedata.normalize("NFC", abs_path.replace("\\", "/"))
        filename = os.path.basename(abs_path)
        source_dir = unicodedata.normalize(
            "NFC", os.path.dirname(abs_path).replace("\\", "/")
        )

        size_bytes: int | None
        raw_size = getattr(file_item, "size", None)
        if isinstance(raw_size, int) and raw_size >= 0:
            size_bytes = raw_size
        else:
            try:
                size_bytes = (
                    os.path.getsize(abs_path) if os.path.isfile(abs_path) else None
                )
            except OSError:
                size_bytes = None

        width = getattr(file_item, "width", None)
        height = getattr(file_item, "height", None)

        try:
            rel_path = os.path.relpath(abs_path, normalized_dir) if normalized_dir else filename
        except ValueError:
            rel_path = filename
        items.append(
            {
                "index": len(items),
                "path": norm_path,
                "rel": unicodedata.normalize("NFC", rel_path.replace("\\", "/")),
                "source_dir": source_dir
                or unicodedata.normalize("NFC", normalized_dir.replace("\\", "/")),
                "filename": filename,
                "source_type": source_type,
                "size_bytes": size_bytes,
                "width": width if isinstance(width, int) and width > 0 else None,
                "height": height if isinstance(height, int) and height > 0 else None,
            }
        )
    return items


def browse_server_directory(
    target_dir: str = "",
    include_subfolders: bool = False,
    file_types: str = "all",
    sort_order: str = "natural",
) -> dict[str, Any]:
    """List subdirectories and matching sequence files (image or video)."""
    clean_dir = normalize_dir(_normalize_str_path(target_dir))
    if not clean_dir:
        clean_dir = os.getcwd()

    abs_dir = os.path.abspath(os.path.expanduser(clean_dir))
    if not os.path.exists(abs_dir) or not os.path.isdir(abs_dir):
        return {
            "ok": False,
            "error": f"Directory not found: {abs_dir}",
            "dir": abs_dir.replace("\\", "/"),
            "parent": os.path.dirname(abs_dir).replace("\\", "/"),
            "dirs": [],
            "files": [],
            "items": [],
            "total": 0,
            "sequence_signature": "",
            "resolution_mismatch": False,
        }

    subdirs: list[dict[str, str]] = []
    try:
        with os.scandir(abs_dir) as entries:
            for entry in entries:
                if _is_hidden_or_macos_meta(entry.name):
                    continue
                try:
                    if entry.is_dir(follow_symlinks=True):
                        subdirs.append(
                            {
                                "name": unicodedata.normalize("NFC", entry.name),
                                "path": unicodedata.normalize(
                                    "NFC", os.path.abspath(entry.path).replace("\\", "/")
                                ),
                            }
                        )
                except OSError:
                    continue
    except OSError as exc:
        return {
            "ok": False,
            "error": f"Cannot read directory: {exc}",
            "dir": abs_dir.replace("\\", "/"),
            "parent": os.path.dirname(abs_dir).replace("\\", "/"),
            "dirs": [],
            "files": [],
            "items": [],
            "total": 0,
            "sequence_signature": "",
            "resolution_mismatch": False,
        }

    subdirs.sort(key=lambda d: d["name"].lower())

    scan_res = ImageScanner.scan(abs_dir, file_types, include_subfolders)
    sorted_files = ImageSorter.sort(scan_res.files, sort_order)
    items = build_sequence_items(abs_dir, sorted_files, source_type="server_browse")
    file_paths = [entry["path"] for entry in items]
    mismatch = bool(scan_res.resolution_mismatch) or _has_resolution_mismatch(items)

    register_sources(files=file_paths, dirs=[abs_dir])
    parent_dir = os.path.dirname(abs_dir)
    return {
        "ok": True,
        "dir": unicodedata.normalize("NFC", abs_dir.replace("\\", "/")),
        "parent": unicodedata.normalize("NFC", parent_dir.replace("\\", "/"))
        if parent_dir and parent_dir != abs_dir
        else "",
        "dirs": subdirs,
        "files": file_paths,
        "items": items,
        "total": len(items),
        "sequence_signature": _build_sequence_signature(items),
        "resolution_mismatch": mismatch,
    }


def _load_raw_image_batch(items: list[dict[str, Any]]) -> torch.Tensor:
    """Load original images sequentially without resizing/cropping; reject if dimensions mismatch."""
    if not items:
        return _empty_image()

    if _has_resolution_mismatch(items):
        dims = sorted({
            f"{entry.get('width')}x{entry.get('height')}"
            for entry in items
            if isinstance(entry.get("width"), int)
            and isinstance(entry.get("height"), int)
        })
        raise ValueError(
            f"{RESOLUTION_MISMATCH_TEXT} "
            f"({len(items)} images in folder: {', '.join(dims)}; "
            "re-select files to replace an uploaded set, or Clear first.)"
        )

    frames: list[torch.Tensor] = []
    expected_shape: tuple[int, int, int] | None = None

    for entry in items:
        target_path = str(entry.get("path") or "")
        if not target_path or not os.path.isfile(target_path):
            raise FileNotFoundError(f"Sequence image not found: {target_path}")

        img, _ = ImageLoader.load(target_path)
        batched = _ensure_batch_tensor(img)
        if batched.ndim != 4 or batched.numel() == 0:
            raise ValueError(f"Invalid image tensor loaded from: {target_path}")

        for b_idx in range(int(batched.shape[0])):
            frame = batched[b_idx : b_idx + 1]
            shape_hwc = (int(frame.shape[1]), int(frame.shape[2]), int(frame.shape[3]))
            if expected_shape is None:
                expected_shape = shape_hwc
            elif shape_hwc != expected_shape:
                raise ValueError(RESOLUTION_MISMATCH_TEXT)
            frames.append(frame)

    if not frames:
        return _empty_image()
    return torch.cat(frames, dim=0)

# --- Node Definition ---


class VideoSeqLoader:
    """Scan a directory/sequence and emit batch IMAGE, sequence JSON, count, and directory."""

    CATEGORY = "video/sequencer"
    FUNCTION = "scan"
    RETURN_TYPES = ("IMAGE", "STRING", "STRING", "STRING", "STRING", "INT")
    RETURN_NAMES = ("IMAGE", "SEQUENCE", "REF_VIDEO", "DIRECTORY", "PROMPTS", "TOTAL")
    OUTPUT_TOOLTIPS = (
        "Output: Image batch tensor; requires matching dimensions. Wire to Queuer first_frame or last_frame.",
        "Output: File list only; no images are actually loaded. Wire to Queuer first_frame or last_frame.",
        "Output: Reference video list (JSON manifest). Wire to Queuer ref_video; its REF_VIDEO output is the current video path string.",
        "Output: Source folder; in pure txt2img (no files, prompts loaded) the prompt folder instead, empty when that folder is named prompts. Wire to Viewer/Saver directory for %source_folder.",
        "Output: Prompt sequence from the prompt editor folder (prompts.json / single-prompt JSON); always active when prompts exist. Connect to the Queuer prompts input.",
        "Output: File count (images or reference videos), or prompt count when no files are loaded.",
    )

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, Any]:
        return {
            "required": {
                "output_method": (list(OUTPUT_METHODS), {"default": "image", "tooltip": "IMAGE: batch tensor. SEQUENCE: file list only. REF_VIDEO: reference video list. PROMPTS is always active alongside any of them."}),
                "directory": ("STRING", {"default": "", "tooltip": "Image folder, or reference video folder in ref_video mode. Prompt JSON has its own folder, chosen in the prompt editor below."}),
                "include_subfolders": ("BOOLEAN", {"default": False, "tooltip": "Also load files from subfolders."}),
                "file_types": (list(FILE_TYPE_MAP.keys()), {"default": "all", "tooltip": "File types to load; image formats, or video formats in ref_video mode."}),
                "sort_order": (list(SORT_ORDERS), {"default": "natural", "tooltip": "Order of files in the sequence."}),
            },
            "optional": {
                # Set only from the prompt editor; the frontend hides this
                # widget so the image directory never shows a prompt folder.
                "prompt_directory": ("STRING", {"default": "", "tooltip": "Prompt JSON folder, chosen in the prompt editor."}),
            },
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID", "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    @classmethod
    def IS_CHANGED(
        cls,
        directory: str,
        include_subfolders: bool,
        file_types: str,
        sort_order: str,
        output_method: str = "image",
        prompt_directory: str = "",
        prompt: Any = None,
        unique_id: Any = None,
    ) -> str:
        norm_dir = normalize_dir(_normalize_str_path(directory))
        prompt_dir = normalize_dir(_normalize_str_path(prompt_directory))
        method = output_method if output_method in OUTPUT_METHODS else "image"
        file_types = synced_file_types(method, file_types)
        sig_parts = [
            norm_dir,
            str(bool(include_subfolders)),
            str(file_types),
            str(sort_order),
            method,
            prompt_dir,
        ]
        if norm_dir and os.path.isdir(norm_dir):
            try:
                st = os.stat(norm_dir)
                sig_parts.extend([str(st.st_mtime_ns), str(len(os.listdir(norm_dir)))])
                scan_res = ImageScanner.scan(
                    norm_dir, file_types, bool(include_subfolders)
                )
                sorted_files = ImageSorter.sort(scan_res.files, sort_order)
                for f_item in sorted_files:
                    f_path = getattr(f_item, "path", str(f_item))
                    if _is_hidden_or_macos_meta(f_path):
                        continue
                    try:
                        fst = os.stat(f_path)
                        sig_parts.append(
                            f"{os.path.basename(f_path)}:{fst.st_size}:{fst.st_mtime_ns}"
                        )
                    except OSError:
                        sig_parts.append(str(f_path))
            except OSError:
                sig_parts.append("stat_err")
        # Prompt folder signature is independent of the image directory,
        # so a prompt-only setup still notices JSON edits.
        if prompt_dir and os.path.isdir(prompt_dir):
            try:
                for name in sorted(os.listdir(prompt_dir)):
                    if name.lower().endswith(".json"):
                        fst = os.stat(os.path.join(prompt_dir, name))
                        sig_parts.append(f"prompt:{name}:{fst.st_size}:{fst.st_mtime_ns}")
            except OSError:
                sig_parts.append("prompt_stat_err")
        return hashlib.sha256("|".join(sig_parts).encode("utf-8")).hexdigest()

    def scan(
        self,
        directory: str,
        include_subfolders: bool = False,
        file_types: str = "all",
        sort_order: str = "natural",
        output_method: str = "image",
        prompt_directory: str = "",
        prompt: Any = None,
        unique_id: Any = None,
        extra_pnginfo: Any = None,
    ) -> dict[str, Any]:
        method = output_method if output_method in OUTPUT_METHODS else "image"
        file_types = synced_file_types(method, file_types)
        _validate_output_method(method, prompt, unique_id)
        normalized_dir = normalize_dir(_normalize_str_path(directory))
        norm_dir_str = (
            unicodedata.normalize("NFC", normalized_dir.replace("\\", "/"))
            if normalized_dir
            else ""
        )

        # Prompt folder is fully independent of the image directory: no
        # fallback either way. An unset prompt folder means no prompts.
        prompt_dir = normalize_dir(_normalize_str_path(prompt_directory))
        prompt_items = scan_prompt_directory(prompt_dir) if prompt_dir else []
        prompts_json = encode_prompt_sequence(prompt_items)

        if not normalized_dir or not os.path.isdir(normalized_dir):
            empty_json = json.dumps([])
            empty_ref = encode_ref_video_sequence([])
            empty_img = _empty_image()
            return {
                "ui": {
                    "sequence": [empty_json],
                    "ref_video": [empty_ref],
                    "ref_total": [0],
                    "total": [len(prompt_items)],
                    "directory": [norm_dir_str],
                    "include_subfolders": [bool(include_subfolders)],
                    "output_method": [method],
                    "file_types": [file_types],
                    "sequence_signature": [""],
                    "resolution_mismatch": [False],
                    "prompts": [prompts_json],
                    "prompt_total": [len(prompt_items)],
                },
                "result": (empty_img, empty_json, empty_ref, _directory_output(norm_dir_str, prompt_dir, prompt_items, []), prompts_json, len(prompt_items)),
            }

        result = ImageScanner.scan(normalized_dir, file_types, include_subfolders)
        sorted_files = ImageSorter.sort(result.files, sort_order)
        items = build_sequence_items(
            normalized_dir, sorted_files, source_type="local_path"
        )
        register_sources(
            files=[entry["path"] for entry in items], dirs=[normalized_dir]
        )
        # Only the active method carries its list; inactive outputs are
        # empty placeholders and _validate_output_method rejects their use.
        sequence_json = json.dumps(items, ensure_ascii=False) if method == "sequence" else json.dumps([])
        ref_json = encode_ref_video_sequence(items) if method == "ref_video" else encode_ref_video_sequence([])
        seq_sig = _build_sequence_signature(items)
        mismatch = bool(result.resolution_mismatch) or _has_resolution_mismatch(items)

        total = len(items) if items else len(prompt_items)
        image_tensor = (
            _load_raw_image_batch(items) if method == "image" else _empty_image()
        )

        return {
            "ui": {
                "sequence": [sequence_json],
                "ref_video": [ref_json],
                "ref_total": [len(items) if method == "ref_video" else 0],
                "file_types": [file_types],
                "total": [total],
                "prompts": [prompts_json],
                "prompt_total": [len(prompt_items)],
                "prompt_names": [[e["name"] for e in prompt_items]],
                "directory": [norm_dir_str],
                "include_subfolders": [bool(include_subfolders)],
                "output_method": [method],
                "sequence_signature": [seq_sig],
                "resolution_mismatch": [mismatch],
            },
            "result": (image_tensor, sequence_json, ref_json, _directory_output(norm_dir_str, prompt_dir, prompt_items, items), prompts_json, total),
        }


NODE_CLASS_MAPPINGS = {"VideoSeqLoader": VideoSeqLoader}
NODE_DISPLAY_NAME_MAPPINGS = {"VideoSeqLoader": "VideoSeq Loader"}