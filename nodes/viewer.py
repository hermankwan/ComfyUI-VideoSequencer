# © 2027 Herman Kwan | Released under the MIT License
# nodes/viewer.py
# A/B video preview node; sourceless frames cache as scoped display copies.
# @layer backend
# @version v0.1.0.20261230.3 | @date 2026-12-30 | Every widget carries its own tooltip

from __future__ import annotations

import hashlib
import os
from typing import Any

import numpy as np
import torch
from PIL import Image

from ..modules import cache_store
from ..modules.member_source import (
    directory_input_is_prompt_folder,
    resolve_member_prompt,
    resolve_source_path,
)
from ..modules.path_registry import register_sources
from ..modules.video_io import make_video, unwrap_video
from ..modules.video_writer import wav_bytes

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}


# --- Tensor and source helpers ---


def _frame_pil(tensor: torch.Tensor, sub: int) -> Image.Image:
    frame = tensor[sub] if tensor.ndim == 4 else tensor
    arr = np.clip(frame.detach().cpu().numpy() * 255.0, 0, 255).astype(np.uint8)
    if arr.ndim == 3 and arr.shape[2] == 1:
        arr = arr[:, :, 0]
    return Image.fromarray(arr)


def _digest(pil_img: Image.Image) -> str:
    raw = np.ascontiguousarray(pil_img).tobytes()
    head = f"{pil_img.size[0]}x{pil_img.size[1]}:{pil_img.mode}:".encode()
    return hashlib.sha256(head + raw).hexdigest()[:12]


def _sanitize_label(source_label: str) -> str:
    base = os.path.basename(str(source_label or "").replace("\\", "/").split("?")[0])
    return "".join(ch if ch.isalnum() or ch in ("-", "_", ".") else "_" for ch in base)[:48]


def _source_matches(pil_img: Image.Image, source_path: str) -> bool:
    """True only when the tensor is that source file, so direct reading is exact."""
    clean = str(source_path or "").strip()
    if not clean or os.path.splitext(clean.lower())[1] not in IMAGE_EXTS:
        return False
    if not os.path.isfile(clean):
        return False
    try:
        with Image.open(clean) as source:
            if source.size != pil_img.size:
                return False
            left = np.asarray(pil_img.convert("RGB"), dtype=np.int16)
            right = np.asarray(source.convert("RGB"), dtype=np.int16)
        return left.shape == right.shape and int(np.abs(left - right).max()) <= 2
    except Exception:
        return False


# --- Identity from the submitted workflow ---


def _identity(extra_pnginfo: Any, unique_id: Any) -> tuple[str, str]:
    workflow = extra_pnginfo.get("workflow") if isinstance(extra_pnginfo, dict) else None
    if not isinstance(workflow, dict):
        return "", ""
    extra = workflow.get("extra") if isinstance(workflow.get("extra"), dict) else {}
    workflow_uid = cache_store.valid_token(extra.get("vseq_workflow_uid"))
    viewer_uid = ""
    for node in workflow.get("nodes") or []:
        if isinstance(node, dict) and str(node.get("id")) == str(unique_id):
            props = node.get("properties") if isinstance(node.get("properties"), dict) else {}
            viewer_uid = cache_store.valid_token(
                props.get("vseq_node_uid") or props.get("vseq_instance_uid")
            )
            break
    return workflow_uid, viewer_uid


def _is_member(prompt: Any, unique_id: Any) -> bool:
    """Member means a Queuer is reachable upstream of this Viewer in the prompt."""
    if not isinstance(prompt, dict) or unique_id is None:
        return False
    seen: set[str] = set()
    stack = [str(unique_id)]
    while stack:
        node_id = stack.pop()
        if node_id in seen:
            continue
        seen.add(node_id)
        entry = prompt.get(node_id)
        if not isinstance(entry, dict):
            continue
        if entry.get("class_type") == "VideoSeqQueuer":
            return True
        inputs = entry.get("inputs") if isinstance(entry.get("inputs"), dict) else {}
        for value in inputs.values():
            if isinstance(value, (list, tuple)) and value:
                stack.append(str(value[0]))
    return False


def _member_step(prompt: Any, unique_id: Any) -> int:
    """Member step is the upstream Queuer index carried by this prompt."""
    if not isinstance(prompt, dict) or unique_id is None:
        return 0
    seen: set[str] = set()
    stack = [str(unique_id)]
    while stack:
        node_id = stack.pop()
        if node_id in seen:
            continue
        seen.add(node_id)
        entry = prompt.get(node_id)
        if not isinstance(entry, dict):
            continue
        inputs = entry.get("inputs") if isinstance(entry.get("inputs"), dict) else {}
        if entry.get("class_type") == "VideoSeqQueuer":
            raw = inputs.get("index")
            if isinstance(raw, (int, float)) and not isinstance(raw, bool):
                return max(0, int(raw))
            return 0
        for value in inputs.values():
            if isinstance(value, (list, tuple)) and value:
                stack.append(str(value[0]))
    return 0


def _next_scope_step(workflow_uid: str, viewer_uid: str) -> int:
    """Generic runs append after the scope's last cached step."""
    try:
        scope = cache_store.scope_dir(None, workflow_uid, viewer_uid)
    except cache_store.CacheScopeError:
        return 1
    owner = cache_store.read_owner(scope) or {}
    frames = owner.get("frames") if isinstance(owner.get("frames"), dict) else {}
    steps = [int(f.get("step") or 0) for f in frames.values() if isinstance(f, dict)]
    return max(steps, default=0) + 1


# --- Node ---


class VideoSeqViewer:
    CATEGORY = "video/sequencer"
    FUNCTION = "view"
    RETURN_TYPES = ("VIDEO", "AUDIO")
    RETURN_NAMES = ("VIDEO", "AUDIO")
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, Any]:
        return {
            "required": {"video_a": ("VIDEO", {"tooltip": "Segment video (VIDEO object; a migrated IMAGE frame batch is also accepted)."})},
            "optional": {
                "video_b": ("VIDEO", {"tooltip": "Compare video for A/B wipe/toggle."}),
                "audio": ("AUDIO", {"tooltip": "Soundtrack passthrough; defaults to the video's own audio."}),
                "directory": ("STRING", {"default": "", "forceInput": True, "tooltip": "Source folder: wire Loader DIRECTORY here."}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
            },
        }

    def view(
        self,
        video_a: Any = None,
        video_b: Any = None,
        audio: Any = None,
        directory: str = "",
        image_path: str | None = None,
        unique_id: Any = None,
        prompt: Any = None,
        extra_pnginfo: Any = None,
    ) -> dict[str, Any]:
        parts_a = unwrap_video(video_a)
        if parts_a is None:
            raise ValueError("No valid video_a provided.")
        parts_b = unwrap_video(video_b)
        # VIDEO objects yield frames+audio via get_components; a migrated
        # IMAGE link yields the frame batch directly. An opaque VIDEO
        # with no extractable frames still passes through below.
        frames_a = parts_a.frames if isinstance(parts_a.frames, torch.Tensor) \
            and parts_a.frames.numel() > 0 else None
        frames_b = parts_b.frames if parts_b is not None and isinstance(
            parts_b.frames, torch.Tensor) and parts_b.frames.numel() > 0 else None
        audio_out = audio if audio is not None else parts_a.audio
        video_out = video_a if parts_a.is_video_object else (
            make_video(frames_a, audio_out, parts_a.frame_rate) or video_a)

        workflow_uid, viewer_uid = _identity(extra_pnginfo, unique_id)
        member = _is_member(prompt, unique_id)
        # A wired DIRECTORY names no file; member inference resolves the
        # current frame so the source side can match and show its size.
        raw_directory = directory or image_path or ""
        prompt_folder_directory = directory_input_is_prompt_folder(
            prompt, unique_id, raw_directory,
        )
        clean_path = resolve_source_path(
            raw_directory, prompt, unique_id, ("video_a", "video_b"),
            _member_step(prompt, unique_id),
            directory_is_label_only=prompt_folder_directory,
        )
        # Step identity is internal: member prompts carry the Queuer index,
        # generic runs append after the scope's last cached frame.
        safe_step = _member_step(prompt, unique_id) or (
            _next_scope_step(workflow_uid, viewer_uid) if workflow_uid and viewer_uid else 1
        )
        frame_a = _frame_pil(frames_a, 0) if frames_a is not None else None
        ui: dict[str, Any] = {
            "video_a_width": [frame_a.size[0] if frame_a else 0],
            "video_a_height": [frame_a.size[1] if frame_a else 0],
            "image_width": [frame_a.size[0] if frame_a else 0],
            "image_height": [frame_a.size[1] if frame_a else 0],
            "workflow_uid": [workflow_uid],
            "viewer_uid": [viewer_uid],
            "member": [member],
            "step": [safe_step],
            "batch_count": [int(frames_a.shape[0]) if frames_a is not None
                            and frames_a.ndim == 4 else 1 if frames_a is not None else 0],
            "frame_rate_a": [parts_a.frame_rate or 0],
        }
        ui["batch_count_a"] = ui["batch_count"]
        prompt_entry = resolve_member_prompt(
            prompt, unique_id, ("video_a", "video_b"), safe_step
        )
        if prompt_entry["prompt"]:
            ui["prompt_name"] = [prompt_entry["name"]]
            ui["prompt_text"] = [prompt_entry["prompt"]]
        if prompt_folder_directory and not clean_path:
            # Pure txt2img: the prompt folder is the frame's source folder,
            # shown as source_dir without inventing a source file.
            prompt_dir = str(raw_directory).replace("\\", "/").rstrip("/")
            if prompt_dir and prompt_dir.rsplit("/", 1)[-1].casefold() != "prompts":
                ui["source_dir"] = [prompt_dir]
                ui["source_folder"] = [prompt_dir.rsplit("/", 1)[-1]]
        if clean_path:
            ui["source_path"] = [clean_path]
            if "/" in clean_path:
                ui["source_dir"] = [clean_path.rsplit("/", 1)[0]]
            if _sanitize_label(clean_path):
                ui["video_a_filename"] = [_sanitize_label(clean_path)]

        evicted: list[dict[str, str]] = []
        errors: list[str] = []

        def previews(tensor: torch.Tensor, kind: str, source_path: str) -> list[dict[str, Any]]:
            """One preview per batch frame; source frames read direct, others cache."""
            count = int(tensor.shape[0]) if tensor.ndim == 4 else 1
            out: list[dict[str, Any]] = []
            for sub in range(count):
                pil_img = _frame_pil(tensor, sub)
                base = {
                    "step": safe_step,
                    "sub": sub,
                    "batch_index": sub,
                    "kind": kind,
                    "orig_width": pil_img.size[0],
                    "orig_height": pil_img.size[1],
                    "orig_size_bytes": None,
                    "width": pil_img.size[0],
                    "height": pil_img.size[1],
                    "display_name": _sanitize_label(clean_path if kind == "a" else ""),
                }
                # Only a frame that is its source file may skip the cache.
                if sub == 0 and _source_matches(pil_img, source_path):
                    register_sources(files=[source_path])
                    out.append(
                        {
                            **base,
                            "display_name": _sanitize_label(source_path),
                            "filename": os.path.basename(source_path.replace("\\", "/")),
                            "subfolder": "",
                            "type": "source",
                            "full_path": str(source_path).replace("\\", "/"),
                            "source_path": str(source_path).replace("\\", "/"),
                            "cache_name": None,
                            "cache_rel": None,
                            "size_bytes": os.path.getsize(source_path),
                            "orig_size_bytes": os.path.getsize(source_path),
                        }
                    )
                    continue
                if not workflow_uid or not viewer_uid:
                    message = (
                        "Viewer cache identity is missing (workflow/node UID); "
                        "preview was not cached."
                    )
                    errors.append(message)
                    out.append({**base, "full_path": "", "cache_error": message})
                    continue
                try:
                    saved = cache_store.save_display_copy(
                        None,
                        workflow_uid,
                        viewer_uid,
                        pil_img,
                        step=safe_step,
                        sub=sub,
                        kind=kind,
                        digest=_digest(pil_img),
                        member=member,
                    )
                except Exception as exc:
                    # Save failure shows a placeholder; another frame is never substituted.
                    message = f"Viewer cache save failed: {exc}"
                    errors.append(message)
                    out.append({**base, "full_path": "", "cache_error": message})
                    continue
                evicted.extend(saved["evicted"])
                out.append(
                    {
                        **base,
                        "filename": saved["filename"],
                        "subfolder": saved["rel_path"].rsplit("/", 1)[0],
                        "type": "cache",
                        "full_path": saved["path"].replace("\\", "/"),
                        "source_path": None,
                        "cache_name": saved["filename"],
                        "cache_rel": saved["rel_path"],
                        # Display-copy bytes are never presented as the image size.
                        "display_size_bytes": saved["size_bytes"],
                        "width": saved["width"],
                        "height": saved["height"],
                    }
                )
            return out

        # Both sides compare against the one sequence path; a pixel-identical
        # frame reads its source in place and is never cached.
        previews_a = previews(frames_a, "a", clean_path) if frames_a is not None else []
        ui["vseq_previews"] = [previews_a]
        ui["frames"] = [
            [
                {
                    "step": p["step"],
                    "sub": p["sub"],
                    "path": p.get("full_path", ""),
                    "cache_name": p.get("cache_name"),
                    "cache_error": p.get("cache_error"),
                    "orig_width": p.get("orig_width"),
                    "orig_height": p.get("orig_height"),
                    "orig_size_bytes": p.get("orig_size_bytes"),
                    "source_path": p.get("source_path"),
                }
                for p in previews_a
            ]
        ]
        if previews_a:
            ui["vseq_preview"] = [previews_a[0]]
            if previews_a[0].get("full_path"):
                ui["video_a_preview_path"] = [previews_a[0]["full_path"]]
            if previews_a[0].get("orig_size_bytes"):
                ui["video_a_size_bytes"] = [previews_a[0]["orig_size_bytes"]]
                ui["size_bytes"] = [previews_a[0]["orig_size_bytes"]]

        if frames_b is not None:
            frame_b = _frame_pil(frames_b, 0)
            ui["video_b_width"] = [frame_b.size[0]]
            ui["video_b_height"] = [frame_b.size[1]]
            ui["batch_count_b"] = [int(frames_b.shape[0]) if frames_b.ndim == 4 else 1]
            ui["frame_rate_b"] = [(parts_b.frame_rate or 0) if parts_b else 0]
            previews_b = previews(frames_b, "b", clean_path)
            ui["vseq_compares"] = [previews_b]
            if previews_b:
                ui["vseq_compare"] = [previews_b[0]]
                if previews_b[0].get("full_path"):
                    ui["compare_path"] = [previews_b[0]["full_path"]]
                if previews_b[0].get("orig_size_bytes"):
                    ui["video_b_size_bytes"] = [previews_b[0]["orig_size_bytes"]]

        # Segment soundtrack (explicit audio wins, else the video's own,
        # e.g. MiniMax H3) caches beside the frames so playback has sound.
        encoded_audio = wav_bytes(audio_out) if audio_out is not None else None
        if encoded_audio is not None:
            data, sample_rate, duration = encoded_audio
            if workflow_uid and viewer_uid:
                try:
                    saved_audio = cache_store.save_audio_copy(
                        None, workflow_uid, viewer_uid, data,
                        step=safe_step,
                        digest=hashlib.sha256(data).hexdigest()[:12],
                        member=member,
                    )
                    evicted.extend(saved_audio["evicted"])
                    ui["audio"] = [{
                        "step": safe_step,
                        "cache_name": saved_audio["filename"],
                        "cache_rel": saved_audio["rel_path"],
                        "full_path": saved_audio["path"].replace("\\", "/"),
                        "sample_rate": sample_rate,
                        "duration": duration,
                    }]
                except Exception as exc:
                    errors.append(f"Viewer audio cache save failed: {exc}")
            else:
                errors.append(
                    "Viewer cache identity is missing (workflow/node UID); "
                    "segment audio was not cached.")

        if frames_a is None:
            errors.append(
                "video_a carries no extractable frames (no get_components "
                "images); preview skipped, VIDEO passed through.")
        ui["cache_evicted"] = [evicted]
        if errors:
            ui["cache_error"] = [errors[0]]
        return {"ui": ui, "result": (video_out, audio_out)}


NODE_CLASS_MAPPINGS = {"VideoSeqViewer": VideoSeqViewer}
NODE_DISPLAY_NAME_MAPPINGS = {"VideoSeqViewer": "VideoSeq Viewer"}
