# © 2027 Herman Kwan | Released under the MIT License
# nodes/queuer.py
# First/last frame, reference video, and prompt queue controller node.
# @layer backend
# @version v0.1.0.20261230.3 | @date 2026-12-30 | Every widget carries its own tooltip

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

import torch

from ..modules.chain_store import chain_last_frame_path, workflow_uid_from
from ..modules.image_processor import ImageLoader, ImageTransformer, SizePolicy
from ..modules.path_registry import register_sources
from ..modules.models import is_video_path
from ..modules.prompt_sequence import PromptFormatError, decode_prompt_sequence
from ..modules.snapshot_store import checkpoint_prompt_block_reason, migrate_doc
from ..utils.helpers import clamp

SLOT_COUNT = 2
DEFAULT_TARGET_MAX_SIDE = 1024
LAST_FRAME_MODES = ("none", "next", "chained", "slot")
MODEL_PRESETS = ("generic", "minimax")
# Pre-release preset spellings read as current names; wan had the same
# no-anchor behaviour as generic, so it reads as generic.
MODEL_PRESET_ALIASES = {"minimax_h3": "minimax", "wan": "generic", "wan_2_2": "generic"}
# Chained anti-drift anchor cadence per preset: H3 skin/colour creeps by
# segment 6, so every 3rd segment ends on the original first frame.
MODEL_PRESET_ANCHOR_EVERY = {"generic": 0, "minimax": 3}
# Output slots: FIRST_FRAME 0, LAST_FRAME 1, REF_VIDEO 2, PROMPT 3, INDEX 4, MAX_TOTAL 5.
_LAST_FRAME_OUTPUT = 1

# --- Tensor & Sequence Helpers ---


def _empty_image() -> torch.Tensor:
    return torch.zeros((1, 64, 64, 3), dtype=torch.float32)


def _ensure_image_bhwc(tensor: Any) -> torch.Tensor:
    if not isinstance(tensor, torch.Tensor) or tensor.numel() == 0:
        return _empty_image()
    t = tensor.detach().float()
    if t.ndim == 3:
        t = t.unsqueeze(0)
    elif t.ndim != 4:
        return _empty_image()
    if t.shape[-1] == 1:
        t = t.repeat(1, 1, 1, 3)
    elif t.shape[-1] > 3:
        t = t[..., :3]
    return t


# --- Slot Payload Classification ---

_SEQUENCE_ITEM_KEYS = ("path", "full_path", "fullPath", "filename", "name", "source_dir")
_SLOT_NAMES = ("first_frame", "last_frame")


def _unsupported_slot(slot_num: int) -> None:
    raise ValueError(
        f"VideoSeq Queuer {_SLOT_NAMES[slot_num - 1]}: unsupported input. "
        "Connect a Loader IMAGE/SEQUENCE output or an IMAGE batch."
    )


def _sequence_items(raw_items: list[Any], slot_num: int) -> list[dict[str, Any]]:
    if not raw_items:
        return []
    if all(isinstance(item, str) and item.strip() for item in raw_items):
        return [{"path": item.strip()} for item in raw_items]
    if all(
        isinstance(item, dict)
        and any(str(item.get(key) or "").strip() for key in _SEQUENCE_ITEM_KEYS)
        for item in raw_items
    ):
        return list(raw_items)
    _unsupported_slot(slot_num)
    return []


def _classify_slot_payload(slot_num: int, payload: Any) -> tuple[str, Any]:
    """Classify one mixed slot payload as empty, image, or sequence by shape."""
    if payload is None:
        return "empty", None
    if isinstance(payload, torch.Tensor):
        return ("image", payload) if payload.numel() > 0 else ("empty", None)
    if isinstance(payload, str):
        text = payload.strip()
        if not text:
            return "empty", None
        try:
            payload = json.loads(text)
        except Exception:
            _unsupported_slot(slot_num)
    if isinstance(payload, list):
        items = _sequence_items(payload, slot_num)
        return ("sequence", items) if items else ("empty", None)
    if isinstance(payload, dict) and payload.get("kind") == "ref_video_sequence":
        raise ValueError(
            f"VideoSeq Queuer {_SLOT_NAMES[slot_num - 1]}: reference videos belong "
            "in the ref_video input, not a frame slot."
        )
    if isinstance(payload, dict) and payload.get("kind") == "prompt_sequence":
        raise ValueError(
            f"VideoSeq Queuer {_SLOT_NAMES[slot_num - 1]}: prompts belong in the "
            "prompts input, not a frame slot."
        )
    if isinstance(payload, dict) and isinstance(payload.get("items"), list):
        items = _sequence_items(payload["items"], slot_num)
        return ("sequence", items) if items else ("empty", None)
    _unsupported_slot(slot_num)
    return "empty", None


def _resolve_slot_payloads(
    new_payloads: tuple[Any, ...], kwargs: dict[str, Any]
) -> list[tuple[str, Any]]:
    """Resolve first/last payloads; legacy slot aliases map 1->first, 2->last."""
    resolved: list[tuple[str, Any]] = []
    for slot_num, payload in enumerate(new_payloads, 1):
        if payload is not None:
            resolved.append(_classify_slot_payload(slot_num, payload))
            continue
        # Legacy names in priority order: mixed slot, then sequence, then image.
        classified = ("empty", None)
        for key in (f"sequence_image_{slot_num}", f"sequence_{slot_num}",
                    f"image_{slot_num}"):
            if key not in kwargs:
                continue
            classified = _classify_slot_payload(slot_num, kwargs[key])
            if classified[0] != "empty":
                break
        resolved.append(classified)
    return resolved


def _resolve_item_path(item: dict[str, Any]) -> str:
    raw_path = str(item.get("path") or item.get("full_path") or item.get("fullPath") or "").strip()
    if raw_path and not raw_path.startswith("/view"):
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        if os.path.isfile(expanded):
            return expanded.replace("\\", "/")
    src_dir = str(item.get("source_dir") or "").strip()
    fname = str(item.get("filename") or item.get("name") or "").strip()
    if src_dir and fname:
        joined = os.path.abspath(os.path.expanduser(os.path.join(src_dir, fname)))
        if os.path.isfile(joined):
            return joined.replace("\\", "/")
    return raw_path.replace("\\", "/") if raw_path else ""


def _wrap_zero_based(step_index: int, item_count: int) -> int:
    """Wrap a 1-based step into a shorter slot so uneven slots cycle until the longest ends."""
    if item_count <= 0:
        return 0
    raw = int(step_index or 0)
    return (max(raw, 1) - 1) % item_count


def _mode_longest(mode: str, first_count: int, last_count: int,
                  prompt_count: int, ref_count: int = 0) -> int:
    """Segment count before the optional total cap, per last_frame_mode.

    none: first/prompt wrap. slot: first/last/prompt wrap. next: K
    keyframes make K-1 segments; more prompts cycle the pairs, wrap pair
    included. chained: prompts drive (a wired total may drive instead).
    Reference videos wrap like any other slot in every mode.
    """
    if mode == "slot":
        base = max(first_count, last_count, prompt_count)
    elif mode == "next":
        base = max(prompt_count, max(first_count - 1, 0))
    elif mode == "chained":
        base = prompt_count
    else:
        base = max(first_count, prompt_count)
    return max(base, ref_count)


def _ref_video_items(payload: Any) -> list[dict[str, Any]]:
    """Parse the ref_video input: Loader manifest, path list, or one path."""
    if payload is None:
        return []
    if isinstance(payload, str):
        text = payload.strip()
        if not text:
            return []
        try:
            payload = json.loads(text)
        except Exception:
            payload = [text]  # A plain path string is a one-video list.
    if isinstance(payload, dict):
        if payload.get("kind") == "prompt_sequence":
            raise ValueError(
                "VideoSeq Queuer ref_video: prompts belong in the prompts "
                "input, not ref_video."
            )
        payload = payload.get("items") if isinstance(payload.get("items"), list) else None
        if payload is None:
            raise ValueError(
                "VideoSeq Queuer ref_video: unsupported input. Connect a "
                "Loader REF_VIDEO output or a video path string."
            )
    if not isinstance(payload, list):
        raise ValueError(
            "VideoSeq Queuer ref_video: unsupported input. Connect a "
            "Loader REF_VIDEO output or a video path string."
        )
    items: list[dict[str, Any]] = []
    for item in payload:
        if isinstance(item, str) and item.strip():
            items.append({"path": item.strip()})
        elif isinstance(item, dict) and any(
            str(item.get(key) or "").strip() for key in _SEQUENCE_ITEM_KEYS
        ):
            items.append(item)
        elif item is not None:
            raise ValueError(
                "VideoSeq Queuer ref_video: unsupported item. Connect a "
                "Loader REF_VIDEO output or a video path string."
            )
    return items


def _resolve_ref_video(items: list[dict[str, Any]], step_index: int) -> tuple[str, int]:
    """Current reference video as a plain absolute path string (wrap)."""
    if not items:
        return "", 0
    idx = _wrap_zero_based(step_index, len(items))
    path = _resolve_item_path(items[idx])
    if not is_video_path(path):
        raise ValueError(
            f"VideoSeq Queuer ref_video step {max(int(step_index or 0), 1)}: "
            f"not a video file: {path or '(no path)'}. Connect a Loader "
            "REF_VIDEO output (output_method ref_video)."
        )
    if not os.path.isfile(path):
        raise FileNotFoundError(
            f"VideoSeq Queuer ref_video step {max(int(step_index or 0), 1)} "
            f"file is missing: {path}"
        )
    register_sources(files=[path])
    return path, idx + 1


def _effective_total(longest_slot: int, total: int) -> tuple[int, str, bool]:
    """Return total, its source, and truncation; a wired total only caps the longest slot."""
    cap = max(0, int(total or 0))
    if longest_slot > 0 and cap > 0:
        return min(longest_slot, cap), "total_cap" if cap < longest_slot else "sequence", cap < longest_slot
    if longest_slot > 0:
        return longest_slot, "sequence", False
    if cap > 0:
        return cap, "total", False
    return 0, "none", False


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


def _resolve_slot_frame(
    slot_num: int,
    kind: str,
    payload: Any,
    step_index: int,
) -> tuple[torch.Tensor, str, dict[str, Any]]:
    if kind == "sequence":
        seq_items = payload
        idx = _wrap_zero_based(step_index, len(seq_items))
        item = seq_items[idx]
        resolved_path = _resolve_item_path(item)
        if not resolved_path or not os.path.isfile(resolved_path):
            raise FileNotFoundError(
                f"VideoSeq Queuer {_SLOT_NAMES[slot_num - 1]} step {max(int(step_index or 0), 1)} "
                f"sequence file is missing: {resolved_path or item.get('filename') or '(no path)'}"
            )
        register_sources(files=[resolved_path])
        loaded_img, _ = ImageLoader.load(resolved_path)
        frame = _ensure_image_bhwc(loaded_img)
        return (
            frame,
            resolved_path,
            {
                "slot": slot_num,
                "count": len(seq_items),
                "index": idx + 1,
                "kind": "list",
                "has_list": True,
            },
        )

    if kind == "image":
        batch = _ensure_image_bhwc(payload)
        batch_len = int(batch.shape[0])
        zero_idx = _wrap_zero_based(step_index, batch_len)
        frame = batch[zero_idx : zero_idx + 1]
        return (
            frame,
            "",
            {
                "slot": slot_num,
                "count": batch_len,
                "index": zero_idx + 1,
                "kind": "image",
                "has_list": batch_len > 1,
            },
        )

    return (
        _empty_image(),
        "",
        {"slot": slot_num, "count": 0, "index": 0, "kind": "empty", "has_list": False},
    )


def _resolve_chain_frame(step_index: int, workflow_uid: str,
                         first_count: int) -> tuple[torch.Tensor, str, dict[str, Any]]:
    """Chained segment >1 starts from the previous segment's saved last frame."""
    path = chain_last_frame_path(workflow_uid, step=step_index - 1)
    if not os.path.isfile(path):
        raise FileNotFoundError(
            f"VideoSeq Queuer chained step {step_index}: previous segment last "
            f"frame not found ({path}). Run from segment 1 with VideoSeq Saver "
            "in the chain, or switch last_frame_mode."
        )
    register_sources(files=[path])
    loaded_img, _ = ImageLoader.load(path)
    return (
        _ensure_image_bhwc(loaded_img),
        path.replace("\\", "/"),
        {"slot": 1, "count": first_count, "index": 1, "kind": "chain",
         "has_list": False},
    )

# --- Checkpoint Prompt Guard ---

_SAFE_UID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_SNAPSHOT_DIR = Path(__file__).resolve().parent.parent / "snapshots"


def _queuer_uid_from(extra: Any, unique_id: Any) -> str:
    workflow = extra.get("workflow") if isinstance(extra, dict) else None
    nodes = workflow.get("nodes") if isinstance(workflow, dict) else None
    if not isinstance(nodes, list) or unique_id is None:
        return ""
    for node in nodes:
        if isinstance(node, dict) and str(node.get("id")) == str(unique_id):
            props = node.get("properties") if isinstance(node.get("properties"), dict) else {}
            uid = str(
                props.get("vseq_node_uid") or props.get("vseq_instance_uid")
                or props.get("vseq_queuer_uid") or ""
            ).strip()
            return uid if _SAFE_UID_RE.fullmatch(uid) else ""
    return ""


def _checkpoint_prompt_block(extra: Any, unique_id: Any) -> str:
    """Backend mirror of the frontend checkpoint prompt gate.

    Queue All is gated in the frontend, but a manual Queue reaches the
    backend directly with an empty prompt payload. Only an exact-identity
    snapshot (workflow + Queuer UID from the submitted workflow) can block,
    and only its newest file is judged; anything unreadable fails open to
    the frontend gate rather than breaking prompt-less workflows.
    """
    workflow_uid = workflow_uid_from(extra)
    queuer_uid = _queuer_uid_from(extra, unique_id)
    if not _SAFE_UID_RE.fullmatch(workflow_uid or "") or not queuer_uid:
        return ""
    try:
        candidates = sorted(_SNAPSHOT_DIR.glob(f"ss_{workflow_uid}_{queuer_uid}_*.json"))
    except OSError:
        return ""
    newest: dict[str, Any] | None = None
    newest_key = (-1, -1.0)
    for candidate in candidates:
        try:
            doc = json.loads(candidate.read_text(encoding="utf-8"))
            mtime = candidate.stat().st_mtime
        except Exception:
            continue
        if not isinstance(doc, dict):
            continue
        if str(doc.get("workflow_uid") or "") != workflow_uid:
            continue
        if str(doc.get("queuer_uid") or doc.get("queuer_id") or "") != queuer_uid:
            continue
        try:
            updated = int(doc.get("updated_at") or 0)
        except (TypeError, ValueError):
            updated = 0
        if (updated, mtime) > newest_key:
            newest, newest_key = doc, (updated, mtime)
    if newest is None:
        return ""
    migrated, _dropped, rejected = migrate_doc(newest, workflow_uid, queuer_uid)
    return "" if rejected else checkpoint_prompt_block_reason(migrated)


# --- Node Definition ---


class VideoSeqQueuer:
    """Step first/last frame and prompt sequences clip by clip with a shared 1-based index."""

    CATEGORY = "video/sequencer"
    FUNCTION = "step"
    RETURN_TYPES = ("IMAGE", "IMAGE", "STRING", "STRING", "INT", "INT")
    RETURN_NAMES = ("FIRST_FRAME", "LAST_FRAME", "REF_VIDEO", "PROMPT", "INDEX", "MAX_TOTAL")
    OUTPUT_TOOLTIPS = (
        "Output: First frame of the current segment; its size is the segment canvas (see uniform_max_side).",
        "Output: Last frame of the current segment (slot/next modes; in "
        "chained mode with model_preset minimax, the original first "
        "frame every 3rd segment, sized to the FIRST_FRAME canvas). "
        "None on other segments: wire LAST_FRAME directly to the model "
        "end-frame input (it accepts no image); do not put Scale or "
        "other IMAGE nodes in between, they fail on None.",
        "Output: Current reference video path (plain string; wire to a video "
        "loader path input or a model reference-video path). Empty when no "
        "ref_video is connected.",
        "Output: Current prompt text.",
        "Output: Current segment index (1-based).",
        "Output: Total segment count.",
    )

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, Any]:
        return {
            "required": {
                "index": ("INT", {"default": 0, "min": 0, "max": 999999, "step": 1, "tooltip": "Current segment index; Queue all advances it, Hold locks it."}),
                "delay_sec": (
                    "FLOAT",
                    {"default": 0.0, "min": 0.0, "max": 3600.0, "step": 0.1,
                     "tooltip": "Wait between segments, in seconds."},
                ),
                "last_frame_mode": (
                    list(LAST_FRAME_MODES),
                    {
                        "default": "none",
                        "tooltip": "none: no last frame (LAST_FRAME is None, leave unwired). "
                        "next: last frame is the next first_frame item (K keyframes = K-1 segments). "
                        "chained: each segment starts from the previous segment's last frame saved by VideoSeq Saver; prompts set the total. "
                        "slot: last frame from the last_frame input (second Loader).",
                    },
                ),
                "model_preset": (
                    list(MODEL_PRESETS),
                    {
                        "default": "generic",
"tooltip": "generic: Wan, LTX, FramePack, Hunyuan, "
                        "CogVideoX and other models, no anchoring. "
                        "minimax: in chained mode every 3rd segment ends "
                        "on the original first frame (wire LAST_FRAME "
                        "directly to the model end-frame input, no Scale "
                        "node in between: other segments carry None) so "
                        "skin/colour drift is pulled back.",
                    },
                ),
                "uniform_max_side": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": "On: size FIRST_FRAME (and LAST_FRAME) proportionally to "
                        "target_max_side before the model. For model width/height, run "
                        "FIRST_FRAME through Scale Image to Total Pixels + Get Image Size "
                        "and wire those numbers: a mismatched resolution selector "
                        "makes the model stretch the frame.",
                    },
                ),
                "target_max_side": (
                    "INT",
                    {
                        "default": DEFAULT_TARGET_MAX_SIDE,
                        "min": 64,
                        "max": 8192,
                        "step": 8,
                        "tooltip": "Long-side cap when uniform_max_side is on; set it to the "
                        "model long side (e.g. 1280 for 720p-class). Smaller frames are "
                        "never upscaled.",
                    },
                ),
                "proportional_only": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "On (recommended): keep aspect ratio, align to a multiple "
                        "of 16 by centre crop, LAST_FRAME cover-cropped to the FIRST_FRAME "
                        "canvas. Off: centre-crop to a square target_max_side canvas.",
                    },
                ),
            },
            "optional": {
                "first_frame": (
                    "*",
                    {
                        "forceInput": True,
                        "display_name": "first_frame",
                        "tooltip": "First frames: Loader IMAGE/SEQUENCE or an IMAGE batch.",
                    },
                ),
                "last_frame": (
                    "*",
                    {
                        "forceInput": True,
                        "display_name": "last_frame",
                        "tooltip": "Last frames from a second Loader IMAGE/SEQUENCE or IMAGE batch; used in slot mode.",
                    },
                ),
                "ref_video": (
                    "*",
                    {
                        "forceInput": True,
                        "display_name": "ref_video",
                        "tooltip": "Reference videos: Loader REF_VIDEO output (output_method ref_video) or a video path string. Wraps like other slots.",
                    },
                ),
                "prompts": (
                    "STRING",
                    {"forceInput": True, "display_name": "prompts", "tooltip": "Prompt sequence: wire Loader PROMPTS here."},
                ),
                "total": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 999999,
                        "step": 1,
                        "forceInput": True,
                        "tooltip": "Optional total cap; empty or 0 follows the longest slot.",
                    },
                ),
            },
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID",
                       "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs: Any) -> float:
        # Legacy slot names arrive via kwargs; always rerun.
        return float("nan")

    def step(
        self,
        index: int = 0,
        delay_sec: float = 0.0,
        last_frame_mode: str = "none",
        model_preset: str | None = None,
        uniform_max_side: bool = False,
        target_max_side: int = DEFAULT_TARGET_MAX_SIDE,
        proportional_only: bool = True,
        first_frame: Any = None,
        last_frame: Any = None,
        ref_video: Any = None,
        total: int | None = None,
        prompts: Any = None,
        prompt: Any = None,
        unique_id: Any = None,
        extra_pnginfo: Any = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        # delay_sec is a frontend Queue All frame-gap cooldown; the backend never sleeps.
        mode = last_frame_mode if last_frame_mode in LAST_FRAME_MODES else "none"
        # Legacy API payloads carry anchor_every instead of a preset.
        if model_preset is None and "anchor_every" in kwargs:
            model_preset = "minimax" if int(kwargs.get("anchor_every") or 0) > 0 else "generic"
        preset = MODEL_PRESET_ALIASES.get(model_preset, model_preset)
        preset = preset if preset in MODEL_PRESETS else "generic"
        anchor_n = MODEL_PRESET_ANCHOR_EVERY[preset]
        slots = _resolve_slot_payloads((first_frame, last_frame), kwargs)
        # The renamed total wins; max_total remains a legacy API alias.
        cap = max(0, int((total if total is not None else kwargs.get("max_total")) or 0))

        slot_counts = [
            len(payload)
            if kind == "sequence"
            else int(_ensure_image_bhwc(payload).shape[0])
            if kind == "image"
            else 0
            for kind, payload in slots
        ]
        first_count, last_count = slot_counts

        # prompt_sequence is the pre-rename API alias; prompts wins.
        if prompts is None:
            prompts = kwargs.get("prompt_sequence")
        try:
            prompt_items = decode_prompt_sequence(prompts) or []
        except PromptFormatError as exc:
            raise ValueError(f"VideoSeq Queuer prompt slot: {exc}") from exc
        if prompts is not None and str(prompts).strip() and decode_prompt_sequence(prompts) is None:
            raise ValueError(
                "VideoSeq Queuer prompt slot: unsupported input. "
                "Connect a Loader PROMPTS output."
            )
        prompt_count = len(prompt_items)
        if prompt_count == 0:
            # Checkpoint prompts cleared after the checkpoint was saved must
            # never resume as an empty (random) prompt, manual Queue included.
            block_reason = _checkpoint_prompt_block(extra_pnginfo, unique_id)
            if block_reason:
                raise ValueError(f"VideoSeq Queuer prompts: {block_reason}")
        ref_items = _ref_video_items(ref_video)
        ref_count = len(ref_items)
        longest_slot = _mode_longest(mode, first_count, last_count, prompt_count, ref_count)
        effective_total, total_source, truncated = _effective_total(longest_slot, cap)
        if total_source == "sequence" and not any(kind == "sequence" for kind, _ in slots):
            total_source = "image_batch" if longest_slot > 1 else "image_single"

        raw_idx = int(index or 0)
        if effective_total <= 0:
            safe_idx = 0 if raw_idx <= 0 else raw_idx
        else:
            safe_idx = 1 if raw_idx <= 0 else clamp(raw_idx, 1, effective_total)

        # Mode wiring checks fail loudly instead of feeding a placeholder
        # frame to the model: a black 64x64 end frame would silently
        # change the generation, and None breaks nodes that require IMAGE.
        last_wired = _LAST_FRAME_OUTPUT in _consumed_output_slots(prompt, unique_id)
        anchor_on = mode == "chained" and anchor_n > 0
        if (mode == "none" or (mode == "chained" and not anchor_on)) and last_wired:
            raise ValueError(
                f"VideoSeq Queuer last_frame_mode is '{mode}' but LAST_FRAME is "
                "connected; it carries no image in this mode. Disconnect "
                "LAST_FRAME, switch last_frame_mode to next/slot, or set "
                "model_preset minimax in chained mode."
            )
        if anchor_on and isinstance(prompt, dict) and prompt and not last_wired:
            raise ValueError(
                "VideoSeq Queuer model_preset is minimax in chained mode "
                "but LAST_FRAME is not connected; the anchor frame would go "
                "nowhere. Wire LAST_FRAME directly to the model end-frame "
                "input (no Scale node in between), or choose model_preset "
                "generic."
            )
        if effective_total > 0 and mode == "slot" and last_count <= 0:
            raise ValueError(
                "VideoSeq Queuer last_frame_mode is 'slot' but last_frame is "
                "empty. Connect a second Loader to last_frame, or switch "
                "last_frame_mode to none/next/chained."
            )
        if effective_total > 0 and mode == "next" and first_count <= 0:
            raise ValueError(
                "VideoSeq Queuer last_frame_mode is 'next' but first_frame is "
                "empty. Connect a Loader to first_frame, or switch "
                "last_frame_mode to none."
            )
        if mode == "chained" and first_count > 1:
            # Segment 1 starts from first_frame #1; later segments start
            # from the previous segment's last frame. Extra first frames
            # would be silently ignored while Total follows the prompts.
            raise ValueError(
                f"VideoSeq Queuer last_frame_mode is 'chained' but "
                f"first_frame has {first_count} images; only #1 is used "
                f"and {first_count - 1} would be ignored (Total follows "
                f"the {prompt_count} prompts). Load one first frame, or "
                "switch last_frame_mode to none/next."
            )
        if mode in ("none", "chained") and last_count > 0:
            raise ValueError(
                f"VideoSeq Queuer last_frame_mode is '{mode}' but the "
                f"last_frame input has {last_count} image(s); it is unused "
                "in this mode. Disconnect last_frame, or switch "
                "last_frame_mode to slot."
            )
        if effective_total > 0 and mode == "chained" and first_count <= 0:
            raise ValueError(
                "VideoSeq Queuer last_frame_mode is 'chained' but first_frame "
                "is empty; segment 1 needs a first frame. Connect a Loader "
                "to first_frame, or switch last_frame_mode to none."
            )

        policy = SizePolicy(
            uniform_max_side=bool(uniform_max_side),
            target_max_side=max(64, int(target_max_side or DEFAULT_TARGET_MAX_SIDE)),
            proportional_only=bool(proportional_only),
        )

        def sized(frame: torch.Tensor) -> torch.Tensor:
            return _ensure_image_bhwc(
                ImageTransformer.apply_size_policy_tensor(frame, policy)
            )

        if mode == "chained" and safe_idx > 1:
            first_img, first_path, first_info = _resolve_chain_frame(
                safe_idx, workflow_uid_from(extra_pnginfo), first_count)
        else:
            first_img, first_path, first_info = _resolve_slot_frame(
                1, slots[0][0], slots[0][1], safe_idx)
        first_img = sized(first_img)

        last_img: torch.Tensor | None = None
        last_path = ""
        last_info = {"slot": 2, "count": last_count, "index": 0,
                     "kind": "empty", "has_list": False}
        if mode == "slot":
            frame, last_path, last_info = _resolve_slot_frame(
                2, slots[1][0], slots[1][1], safe_idx)
            last_img = sized(frame)
        elif anchor_on and safe_idx > 0 and safe_idx % anchor_n == 0:
            # Anchor segment: end on the original first frame so the next
            # chained segment restarts from reference-true skin/colour
            # instead of compounding another generation of drift.
            frame, last_path, last_info = _resolve_slot_frame(
                1, slots[0][0], slots[0][1], 1)
            last_info = {**last_info, "slot": 2, "count": first_count,
                         "kind": "anchor"}
            last_img = sized(frame)
        elif mode == "next" and first_count > 0:
            frame, last_path, last_info = _resolve_slot_frame(
                1, slots[0][0], slots[0][1], safe_idx + 1)
            last_info = {**last_info, "slot": 2, "count": first_count}
            last_img = sized(frame)

        # One canvas per segment: LAST_FRAME is always cover-cropped
        # (never stretched) to the FIRST_FRAME size, uniform sizing or
        # not, so it can wire directly to the model end-frame input.
        # Non-anchor segments carry None, which only an optional model
        # end-frame input accepts; an intermediate Scale node would
        # fail on None, and a placeholder frame would anchor wrongly.
        if last_img is not None:
            last_img = _ensure_image_bhwc(
                ImageTransformer.fit_to_canvas_tensor(
                    last_img, int(first_img.shape[2]), int(first_img.shape[1])
                )
            )

        prompt_entry = (
            prompt_items[_wrap_zero_based(safe_idx, prompt_count)]
            if prompt_count
            else {"name": "", "prompt": ""}
        )
        ref_path, ref_index = _resolve_ref_video(ref_items, safe_idx)

        return {
            "ui": {
                "current_index": [safe_idx],
                "total_counts": [effective_total],
                "total_source": [total_source],
                "truncated": [truncated],
                "total": [cap],
                # Legacy ui key kept one transition for older frontends.
                "max_total": [cap],
                "slot_counts": [slot_counts],
                "ref_count": [ref_count],
                "ref_index": [ref_index],
                "ref_video_path": [ref_path],
                "prompt_count": [prompt_count],
                "last_frame_mode": [mode],
                "model_preset": [preset],
                "anchor_every": [anchor_n],
                "anchor_active": [bool(last_img is not None and anchor_on)],
                "prompt_name": [prompt_entry["name"]],
                "prompt_text": [prompt_entry["prompt"]],
                "slot_indices": [[first_info["index"], last_info["index"]]],
                "delay_sec": [float(delay_sec or 0.0)],
                "delay_applied": [False],
                "slots": [[first_info, last_info]],
                "image_path": [first_path],
                "first_frame_size": [[int(first_img.shape[2]), int(first_img.shape[1])]],
                "last_frame_size": [
                    [int(last_img.shape[2]), int(last_img.shape[1])]
                    if last_img is not None else []
                ],
                "size_policy": [
                    [
                        bool(uniform_max_side),
                        max(64, int(target_max_side or DEFAULT_TARGET_MAX_SIDE)),
                        bool(proportional_only),
                    ]
                ],
            },
            "result": (
                first_img,
                last_img,
                ref_path,
                prompt_entry["prompt"],
                safe_idx,
                effective_total,
            ),
        }


NODE_CLASS_MAPPINGS = {"VideoSeqQueuer": VideoSeqQueuer}
NODE_DISPLAY_NAME_MAPPINGS = {"VideoSeqQueuer": "VideoSeq Queuer"}
