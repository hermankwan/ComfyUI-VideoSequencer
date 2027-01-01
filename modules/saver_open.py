# © 2027 Herman Kwan | Released under the MIT License
# modules/saver_open.py
# Gated system-player opening for Saver history media (video and images).
# @layer backend
# @version v0.1.0.20261228.2 | @date 2026-12-28 | History click opens mp4/webm in system player

from __future__ import annotations

import os
import subprocess
import sys
from typing import Any, Callable

OPENABLE_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif"}
OPENABLE_VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi"}
OPENABLE_MEDIA_EXTS = OPENABLE_IMAGE_EXTS | OPENABLE_VIDEO_EXTS


def _is_within(target: str, root: str) -> bool:
    if not target or not root:
        return False
    try:
        return os.path.commonpath([os.path.realpath(target), os.path.realpath(root)]) == os.path.realpath(root)
    except ValueError:
        return False


def validate_openable_media(
    raw_path: Any,
    *,
    output_dir: str = "",
    is_registered: Callable[[str], bool] | None = None,
) -> tuple[str, str]:
    """Return the real path or an error code; only known output media pass."""
    raw = str(raw_path or "").strip().replace("\\", "/")
    if not raw:
        return "", "missing_path"
    if os.path.splitext(raw.lower())[1] not in OPENABLE_MEDIA_EXTS:
        return "", "not_openable_media"
    real = os.path.realpath(os.path.expanduser(raw))
    if os.path.splitext(real.lower())[1] not in OPENABLE_MEDIA_EXTS:
        return "", "not_openable_media"
    known = _is_within(real, output_dir) if output_dir else False
    if not known and is_registered is not None:
        try:
            known = bool(is_registered(real) or is_registered(raw))
        except Exception:
            known = False
    if not known:
        return "", "unregistered_source"
    if not os.path.isfile(real):
        return "", "not_found"
    return real, ""


def open_with_system_viewer(path: str, *, opener: Callable[[str], None] | None = None) -> None:
    """Open one validated file with the OS default player/viewer, never through a shell."""
    if opener is not None:
        opener(path)
        return
    if sys.platform.startswith("win"):
        os.startfile(path)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", path])
    else:
        subprocess.Popen(["xdg-open", path])


def open_saved_media(
    raw_path: Any,
    *,
    output_dir: str = "",
    is_registered: Callable[[str], bool] | None = None,
    opener: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Validate then open; the result dict is safe to return as JSON."""
    real, code = validate_openable_media(
        raw_path, output_dir=output_dir, is_registered=is_registered
    )
    if code:
        status = 403 if code == "unregistered_source" else 400
        if code == "not_found":
            status = 404
        return {"ok": False, "code": code, "error": "File cannot be opened.", "status": status}
    try:
        open_with_system_viewer(real, opener=opener)
    except Exception as exc:
        return {"ok": False, "code": "open_failed", "error": str(exc), "status": 500}
    return {"ok": True, "path": real, "status": 200}


# Compatibility aliases for the image-era names.
validate_openable_image = validate_openable_media
open_saved_image = open_saved_media
