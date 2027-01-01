# © 2027 Herman Kwan | Released under the MIT License
# modules/member_source.py
# Resolve the current member frame's source file from the prompt graph.
# @layer backend
# @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

from __future__ import annotations

import json
import os
import unicodedata
from collections import deque
from typing import Any

from ..utils.helpers import normalize_dir
from .image_processor import ImageScanner, ImageSorter
from .models import synced_file_types

# Queuer outputs are FIRST_FRAME, LAST_FRAME, REF_VIDEO, PROMPT, INDEX, MAX_TOTAL.
_SLOT_BY_OUTPUT = {0: 1, 1: 2}
# Loader outputs are IMAGE, SEQUENCE, REF_VIDEO, DIRECTORY, PROMPTS, TOTAL; only SEQUENCE (1)
# names per-frame source files, IMAGE (0) is a batch with no single source.
# The legacy IMAGE-first layout also had SEQUENCE at 1.
_LOADER_SEQUENCE_OUTPUT = 1
_LEGACY_LOADER_SEQUENCE_OUTPUT = 1
_SLOT_INPUTS = {1: ("first_frame", "sequence_image_1", "sequence_1"),
                2: ("last_frame", "sequence_image_2", "sequence_2")}


def _clean(raw: Any) -> str:
    text = str(raw or "").strip().strip('"').strip("'")
    return unicodedata.normalize("NFC", text.replace("\\", "/"))


def _is_hidden(path: str) -> bool:
    parts = [p for p in _clean(path).split("/") if p and p not in (".", "..")]
    return any(p == ".DS_Store" or p.startswith("._") or p == "__MACOSX" for p in parts)


def _scan_paths(directory: str, file_types: str, include_subfolders: bool,
                sort_order: str) -> list[str]:
    norm = normalize_dir(_clean(directory))
    if not norm or not os.path.isdir(norm):
        return []
    try:
        result = ImageScanner.scan(norm, file_types or "all", bool(include_subfolders))
        files = ImageSorter.sort(result.files, sort_order or "natural")
    except Exception:
        return []
    paths = []
    for item in files:
        path = os.path.abspath(os.path.expanduser(_clean(getattr(item, "path", str(item)))))
        if not _is_hidden(path) and os.path.isfile(path):
            paths.append(path.replace("\\", "/"))
    return paths


def _pick(paths: list[str], index: int) -> str:
    if not paths:
        return ""
    step = max(int(index or 0), 1)
    return paths[(step - 1) % len(paths)]


def resolve_directory_source(directory: str, index: int) -> str:
    """Pick the index-th image in a directory; a folder alone names no file."""
    return _pick(_scan_paths(directory, "all", False, "natural"), index)


def _link(value: Any) -> tuple[str, int] | None:
    if isinstance(value, (list, tuple)) and len(value) == 2:
        try:
            return str(value[0]), int(value[1])
        except (TypeError, ValueError):
            return None
    return None


def _find_queuer(prompt: dict, unique_id: Any,
                 input_names: tuple[str, ...]) -> tuple[str, int | None] | None:
    """Walk upstream from the image inputs to the Queuer and its feeding slot."""
    target = prompt.get(str(unique_id))
    if not isinstance(target, dict):
        return None
    inputs = target.get("inputs") if isinstance(target.get("inputs"), dict) else {}
    queue: deque[tuple[str, int]] = deque()
    for name in input_names:
        link = _link(inputs.get(name))
        if link:
            queue.append(link)
    seen: set[str] = set()
    while queue:
        node_id, out_slot = queue.popleft()
        entry = prompt.get(node_id)
        if not isinstance(entry, dict):
            continue
        if entry.get("class_type") == "VideoSeqQueuer":
            return node_id, _SLOT_BY_OUTPUT.get(out_slot)
        if node_id in seen:
            continue
        seen.add(node_id)
        node_inputs = entry.get("inputs") if isinstance(entry.get("inputs"), dict) else {}
        for value in node_inputs.values():
            link = _link(value)
            if link:
                queue.append(link)
    return None


def _sequence_paths(prompt: dict, queuer_inputs: dict, slot: int) -> list[str]:
    # Current frame input first; legacy aliases keep their old Loader slot index.
    raw = None
    sequence_output = _LOADER_SEQUENCE_OUTPUT
    for name in _SLOT_INPUTS.get(slot, ()):
        if name in queuer_inputs:
            raw = queuer_inputs.get(name)
            if name.startswith("sequence_") and not name.startswith("sequence_image"):
                sequence_output = _LEGACY_LOADER_SEQUENCE_OUTPUT
            break
    else:
        return []
    link = _link(raw)
    if link:
        loader = prompt.get(link[0])
        if not isinstance(loader, dict) or loader.get("class_type") != "VideoSeqLoader":
            return []
        # A Loader IMAGE batch has no per-frame source file; never rescan
        # its directory as if the slot carried a sequence.
        if link[1] != sequence_output:
            return []
        inputs = loader.get("inputs") if isinstance(loader.get("inputs"), dict) else {}
        directory = inputs.get("directory")
        if not isinstance(directory, str):
            return []
        return _scan_paths(
            directory,
            # A stored cross-family value never scans the wrong family.
            synced_file_types(str(inputs.get("output_method") or ""),
                              str(inputs.get("file_types") or "all")),
            bool(inputs.get("include_subfolders")),
            str(inputs.get("sort_order") or "natural"),
        )
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except Exception:
            return []
    elif isinstance(raw, (list, dict)):
        parsed = raw
    else:
        return []
    items = parsed if isinstance(parsed, list) else parsed.get("items") if isinstance(parsed, dict) else []
    paths = []
    for item in items or []:
        if isinstance(item, dict):
            path = _clean(item.get("path") or item.get("full_path") or "")
            if not path and item.get("source_dir") and item.get("filename"):
                path = _clean(os.path.join(str(item["source_dir"]), str(item["filename"])))
        elif isinstance(item, str):
            path = _clean(item)
        else:
            continue
        if path and os.path.isfile(path):
            paths.append(os.path.abspath(path).replace("\\", "/"))
    return paths


def resolve_member_source_path(prompt: Any, unique_id: Any,
                               input_names: tuple[str, ...],
                               fallback_index: int = 0) -> str:
    """Current frame source file for a member node, independent of any
    directory wiring: Queuer slot affinity + Loader sequence + index wrap."""
    if not isinstance(prompt, dict) or unique_id is None:
        return ""
    found = _find_queuer(prompt, unique_id, input_names)
    if not found:
        return ""
    queuer_id, slot = found
    queuer = prompt.get(queuer_id) or {}
    inputs = queuer.get("inputs") if isinstance(queuer.get("inputs"), dict) else {}
    raw_index = inputs.get("index")
    index = int(raw_index) if isinstance(raw_index, (int, float)) and not isinstance(raw_index, bool) else int(fallback_index or 0)
    mode = str(inputs.get("last_frame_mode") or "none")
    # Chained segments after the first start from the saved chain frame.
    if mode == "chained" and slot in (None, 1) and index > 1:
        from .chain_store import chain_last_frame_path
        # Workflow uid is not in the prompt graph; the legacy single file
        # is the best name available here, matching the legacy chain.
        chain = chain_last_frame_path("", step=index - 1)
        if os.path.isfile(chain):
            return chain.replace("\\", "/")
    slots = [slot] if slot else []
    slots += [s for s in (1, 2) if s not in slots]
    for candidate in slots:
        # next mode: LAST_FRAME is the following first_frame item.
        source_slot = 1 if (mode == "next" and candidate == 2) else candidate
        pick_index = index + 1 if (mode == "next" and candidate == 2) else index
        paths = _sequence_paths(prompt, inputs, source_slot)
        if paths:
            # A known feeding slot with an empty sequence names no file;
            # only an unknown slot may fall through to the primary sequence.
            if slot and candidate != slot:
                return ""
            return _pick(paths, pick_index)
    return ""


def directory_input_is_prompt_folder(prompt: Any, unique_id: Any,
                                     directory: Any,
                                     input_name: str = "directory") -> bool:
    """True when DIRECTORY is wired from a Loader and carries its prompt folder.

    Pure txt2img wires the prompt folder through DIRECTORY as a source-folder
    label; it must never be scanned for a stray image to call the source.
    """
    clean = _clean(directory).rstrip("/")
    if not clean or not isinstance(prompt, dict) or unique_id is None:
        return False
    target = prompt.get(str(unique_id))
    inputs = target.get("inputs") if isinstance(target, dict) else None
    link = _link(inputs.get(input_name)) if isinstance(inputs, dict) else None
    if not link or link[1] != 3:  # DIRECTORY output slot
        return False
    loader = prompt.get(link[0])
    if not isinstance(loader, dict) or loader.get("class_type") != "VideoSeqLoader":
        return False
    loader_inputs = loader.get("inputs") if isinstance(loader.get("inputs"), dict) else {}
    prompt_dir = _clean(loader_inputs.get("prompt_directory")).rstrip("/")
    return bool(prompt_dir) and prompt_dir.casefold() == clean.casefold()


def resolve_source_path(directory: Any, prompt: Any, unique_id: Any,
                        input_names: tuple[str, ...], index: int,
                        directory_is_label_only: bool = False) -> str:
    """Exact file path wins; a directory (or nothing) falls back to member
    inference, then to picking the index-th file in that directory. A
    label-only directory (pure-txt2img prompt folder) names no source file."""
    clean = _clean(directory)
    if clean and os.path.isfile(clean):
        return os.path.abspath(clean).replace("\\", "/")
    member = resolve_member_source_path(prompt, unique_id, input_names, index)
    if member:
        return member
    if clean and os.path.isdir(clean) and not directory_is_label_only:
        return resolve_directory_source(clean, index)
    return ""


def resolve_member_prompt(prompt: Any, unique_id: Any,
                          input_names: tuple[str, ...],
                          fallback_index: int = 0) -> dict[str, str]:
    """Current prompt entry for a member node via Queuer prompt slot wrap."""
    from .prompt_sequence import decode_prompt_sequence, scan_prompt_directory

    empty = {"name": "", "prompt": ""}
    if not isinstance(prompt, dict) or unique_id is None:
        return empty
    found = _find_queuer(prompt, unique_id, input_names)
    if not found:
        return empty
    queuer = prompt.get(found[0]) or {}
    inputs = queuer.get("inputs") if isinstance(queuer.get("inputs"), dict) else {}
    raw_index = inputs.get("index")
    index = int(raw_index) if isinstance(raw_index, (int, float)) and not isinstance(raw_index, bool) else int(fallback_index or 0)
    raw = inputs.get("prompts", inputs.get("prompt_sequence"))
    items: list[dict[str, str]] = []
    link = _link(raw)
    try:
        if link:
            loader = prompt.get(link[0])
            if isinstance(loader, dict) and loader.get("class_type") == "VideoSeqLoader":
                loader_inputs = loader.get("inputs") if isinstance(loader.get("inputs"), dict) else {}
                directory = loader_inputs.get("prompt_directory")
                if isinstance(directory, str) and directory.strip():
                    items = scan_prompt_directory(normalize_dir(_clean(directory)))
        elif raw is not None:
            items = decode_prompt_sequence(raw) or []
    except Exception:
        return empty
    if not items:
        return empty
    return items[(max(index, 1) - 1) % len(items)]
