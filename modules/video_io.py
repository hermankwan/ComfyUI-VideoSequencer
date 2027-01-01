# © 2027 Herman Kwan | Released under the MIT License
# modules/video_io.py
# Unwrap/wrap ComfyUI VIDEO objects (get_components) with graceful fallbacks.
# @layer backend
# @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from typing import Any


@dataclass
class VideoParts:
    """Frames/audio/fps extracted from a VIDEO value, plus the original."""

    frames: Any = None
    audio: Any = None
    frame_rate: float | None = None
    source: Any = None
    is_video_object: bool = False


def _is_frame_batch(value: Any) -> bool:
    shape = getattr(value, "shape", None)
    return shape is not None and len(shape) in (3, 4) and hasattr(value, "ndim")


def _rate(raw: Any) -> float | None:
    try:
        rate = float(raw)
    except (TypeError, ValueError):
        return None
    return rate if rate > 0 else None


def _parts_from_components(components: Any, source: Any) -> VideoParts:
    get = (lambda k: components.get(k)) if isinstance(components, dict) else (
        lambda k: getattr(components, k, None))
    frames = get("images")
    if frames is None:
        frames = get("frames")
    rate = _rate(get("frame_rate"))
    if rate is None:
        rate = _rate(get("fps"))
    return VideoParts(frames=frames, audio=get("audio"), frame_rate=rate,
                      source=source, is_video_object=True)


def unwrap_video(value: Any) -> VideoParts | None:
    """VIDEO object -> parts; frame tensor -> frames; opaque -> passthrough.

    Core VIDEO values (MiniMax H3, LoadVideo, CreateVideo) implement
    get_components() returning images/audio/frame_rate. A migrated legacy
    IMAGE link still delivers a frame tensor and is accepted as frames.
    Anything else stays opaque: callers pass it through and report that
    no preview/save frames could be extracted, never inventing frames.
    """
    if value is None:
        return None
    if _is_frame_batch(value):
        return VideoParts(frames=value, source=value)
    if isinstance(value, dict) and ("images" in value or "frames" in value):
        parts = _parts_from_components(value, value)
        parts.is_video_object = False
        return parts
    get_components = getattr(value, "get_components", None)
    if callable(get_components):
        try:
            return _parts_from_components(get_components(), value)
        except Exception:
            return VideoParts(source=value, is_video_object=True)
    if hasattr(value, "images") or hasattr(value, "frames"):
        return _parts_from_components(value, value)
    return VideoParts(source=value, is_video_object=True)


def _video_components_class() -> Any:
    for module_name, attr in (
        ("comfy_api.latest", "Types"),
        ("comfy_api.util.video_types", "VideoComponents"),
        ("comfy_api.latest._util.video_types", "VideoComponents"),
        ("comfy_api.util", "VideoComponents"),
    ):
        try:
            module = __import__(module_name, fromlist=[attr])
            found = getattr(module, attr, None)
            if attr == "Types":
                found = getattr(found, "VideoComponents", None)
            if found is not None:
                return found
        except Exception:
            continue
    return None


def _wrap_audio(audio: Any) -> Any:
    if audio is None or not isinstance(audio, dict):
        return audio
    for module_name, attr in (
        ("comfy_api.input.basic_types", "AudioInput"),
        ("comfy_api.latest._input.basic_types", "AudioInput"),
    ):
        try:
            module = __import__(module_name, fromlist=[attr])
            return getattr(module, attr)(audio)
        except Exception:
            continue
    return audio


def make_video(frames: Any, audio: Any = None, fps: float | None = None) -> Any:
    """Wrap frames+audio as a core VIDEO object; None outside ComfyUI."""
    if frames is None:
        return None
    try:
        from comfy_api.latest import InputImpl
    except Exception:
        try:
            from comfy_api import input_impl as InputImpl  # type: ignore
        except Exception:
            return None
    components_cls = _video_components_class()
    if components_cls is None:
        return None
    rate = Fraction(_rate(fps) or 24.0).limit_denominator(1001)
    for audio_value in (_wrap_audio(audio), audio, None):
        try:
            components = components_cls(
                images=frames, audio=audio_value, frame_rate=rate)
            return InputImpl.VideoFromComponents(components)
        except Exception:
            continue
    return None
