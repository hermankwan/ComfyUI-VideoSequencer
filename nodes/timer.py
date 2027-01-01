# © 2027 Herman Kwan | Released under the MIT License
# nodes/timer.py
# Batch execution timer node with an optional ANY pass-through slot.
# @layer backend
# @version v0.1.0.20261230.3 | @date 2026-12-30 | Every widget carries its own tooltip

from __future__ import annotations

from typing import Any

from ..utils.helpers import clamp


class VideoSeqTimer:
    """Monitor batch execution time; the frontend owns counting and clocks.

    The ui return echoes the actual total_counts value this prompt ran
    with, so a generic Timer wired to any third-party total output can
    adopt it as its per-prompt denominator on the first frame.
    """

    CATEGORY = "video/sequencer"
    FUNCTION = "timer"
    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("PASSTHROUGH",)
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, Any]:
        return {
            "required": {
                "total_counts": ("INT", {"default": 0, "min": 0, "max": 999999, "tooltip": "Total items: wire Queuer MAX_TOTAL or Loader TOTAL here."}),
            },
            "optional": {
                "passthrough": ("*", {"tooltip": "Any value passed through unchanged."}),
            },
        }

    def timer(self, total_counts: int = 0, passthrough: Any = None) -> dict[str, Any]:
        try:
            raw_val = int(total_counts)
        except (TypeError, ValueError):
            raw_val = 0

        safe_total = clamp(raw_val, 0, 999999)
        return {
            "ui": {"total_counts": [safe_total]},
            "result": (passthrough,),
        }


NODE_CLASS_MAPPINGS = {"VideoSeqTimer": VideoSeqTimer}
NODE_DISPLAY_NAME_MAPPINGS = {"VideoSeqTimer": "VideoSeq Timer"}
