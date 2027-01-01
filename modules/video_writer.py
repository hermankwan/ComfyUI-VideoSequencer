# © 2027 Herman Kwan | Released under the MIT License
# modules/video_writer.py
# Encode an IMAGE frame batch (plus optional AUDIO) to mp4/webm/mov and merge segment clips via ffmpeg.
# @layer backend
# @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

from __future__ import annotations

import io
import os
import re
import shutil
import subprocess
import tempfile
import wave
from typing import Any

import numpy as np


def find_ffmpeg() -> str | None:
    """Locate ffmpeg on PATH or via the imageio-ffmpeg wheel when present."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def _frames_rgb24(images: Any) -> tuple[bytes, int, int, int]:
    arr = images.detach().cpu().numpy() if hasattr(images, "detach") else np.asarray(images)
    if arr.ndim == 3:
        arr = arr[None]
    frames = np.clip(arr * 255.0, 0, 255).astype(np.uint8)
    if frames.shape[-1] == 1:
        frames = np.repeat(frames, 3, axis=-1)
    frames = np.ascontiguousarray(frames[..., :3])
    count, height, width, _ = frames.shape
    # H.264/VP9 with yuv420p need even dimensions; crop one pixel if odd.
    frames = frames[:, : height - height % 2, : width - width % 2]
    return frames.tobytes(), count, frames.shape[2], frames.shape[1]


def _audio_field(audio: Any, key: str) -> Any:
    # AUDIO is a dict in core nodes, but get_components may hand back an
    # object with waveform/sample_rate attributes instead.
    if isinstance(audio, dict):
        return audio.get(key)
    return getattr(audio, key, None)


def wav_bytes(audio: Any) -> tuple[bytes, int, float] | None:
    """Encode an AUDIO value as 16-bit PCM wav; None when it has no samples.

    Returns (data, sample_rate, duration_seconds). The Viewer caches this
    per segment so H3-style soundtracks play back in the browser.
    """
    waveform = _audio_field(audio, "waveform")
    if waveform is None:
        return None
    try:
        arr = waveform.detach().cpu().numpy() if hasattr(waveform, "detach") \
            else np.asarray(waveform)
        if arr.ndim == 3:  # [batch, channels, samples]
            arr = arr[0]
        if arr.ndim == 1:
            arr = arr[None]
        if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
            return None
        channels = int(arr.shape[0])
        sample_rate = int(_audio_field(audio, "sample_rate") or 44100)
        pcm = (np.clip(arr.T, -1.0, 1.0) * 32767).astype(np.int16)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as handle:
            handle.setnchannels(channels)
            handle.setsampwidth(2)
            handle.setframerate(sample_rate)
            handle.writeframes(np.ascontiguousarray(pcm).tobytes())
        return buf.getvalue(), sample_rate, float(arr.shape[1]) / sample_rate
    except Exception:
        return None


def _write_wav(audio: Any, path: str) -> bool:
    encoded = wav_bytes(audio)
    if encoded is None:
        return False
    with open(path, "wb") as handle:
        handle.write(encoded[0])
    return True


# --- Codec / format matrix -------------------------------------------------
# auto resolves per container; an explicit codec outside its container's
# set is an error, never a silent substitution.
CODEC_CHOICES = ("auto", "h264", "h265", "av1", "vp9", "prores")
FORMAT_CODECS = {
    "mp4": ("h264", "h265", "av1"),
    "webm": ("vp9", "av1"),
    "mov": ("prores", "h264", "h265"),
}
AUTO_CODEC = {"mp4": "h264", "webm": "vp9", "mov": "prores"}
_ENCODERS = {
    "h264": "libx264", "h265": "libx265", "av1": "libaom-av1",
    "vp9": "libvpx-vp9", "prores": "prores",
}


def resolve_codec(fmt: str, codec: str = "auto") -> str:
    """Effective codec for a container; ValueError on an invalid pairing."""
    fmt = str(fmt or "").strip().lower().lstrip(".")
    codec = str(codec or "auto").strip().lower()
    if fmt not in FORMAT_CODECS:
        raise ValueError(
            f"Unsupported Saver format {fmt!r}: use mp4, webm, or mov.")
    if codec not in CODEC_CHOICES:
        raise ValueError(
            f"Unsupported Saver codec {codec!r}: use one of "
            + ", ".join(CODEC_CHOICES) + ".")
    if codec == "auto":
        return AUTO_CODEC[fmt]
    if codec not in FORMAT_CODECS[fmt]:
        raise ValueError(
            f"Codec {codec} cannot be stored in {fmt}; {fmt} supports "
            + ", ".join(FORMAT_CODECS[fmt]) + " (or auto).")
    return codec


def _video_codec_args(fmt: str, codec: str, crf: int) -> list[str]:
    """ffmpeg video encoder args; crf is ignored by prores (fixed HQ profile)."""
    args = ["-c:v", _ENCODERS[codec]]
    if codec == "prores":
        return [*args, "-profile:v", "3", "-pix_fmt", "yuv422p10le"]
    if codec in ("vp9", "av1"):
        args += ["-b:v", "0"]
    if codec == "av1":
        args += ["-cpu-used", "4"]
    args += ["-crf", str(max(0, min(51, int(crf)))), "-pix_fmt", "yuv420p"]
    if codec == "h265" and fmt in ("mp4", "mov"):
        args += ["-tag:v", "hvc1"]
    return args


def _audio_codec(fmt: str, codec: str) -> str:
    if fmt == "webm":
        return "libopus"
    return "pcm_s16le" if codec == "prores" else "aac"


def metadata_args(metadata: dict[str, str] | None) -> list[str]:
    """ffmpeg -metadata args; values ride as single argv items (no shell).

    Keys are description (embed_text) and comment (workflow JSON). NUL
    bytes are stripped; empty values are skipped.
    """
    args: list[str] = []
    for key in ("description", "comment"):
        value = str((metadata or {}).get(key) or "").replace("\x00", "")
        if value.strip():
            args += ["-metadata", f"{key}={value}"]
    return args


def _run_ffmpeg(cmd: list[str], raw: bytes | None = None) -> tuple[bool, str]:
    proc = subprocess.run(cmd, input=raw, capture_output=True)
    if proc.returncode == 0:
        return True, ""
    return False, proc.stderr.decode("utf-8", "replace")[-800:]


def write_video_detailed(
    images: Any,
    out_path: str,
    fps: float,
    audio: dict[str, Any] | None = None,
    crf: int = 18,
    codec: str = "auto",
    metadata: dict[str, str] | None = None,
) -> tuple[str, bool]:
    """Encode frames to out_path; returns (path, metadata_applied).

    Metadata (description/comment) rides the encode; if ffmpeg rejects
    it, the encode retries once without metadata so a metadata problem
    never loses the clip.
    """
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError(
            "VideoSeq Saver needs ffmpeg to save video; install ffmpeg and "
            "make sure it is on PATH (or pip install imageio-ffmpeg)."
        )
    raw, count, width, height = _frames_rgb24(images)
    if count == 0 or width == 0 or height == 0:
        raise ValueError("No video frames to save.")
    ext = os.path.splitext(out_path)[1].lower().lstrip(".")
    effective = resolve_codec(ext, codec)
    tmp_audio = None
    base = [
        ffmpeg, "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-r", str(float(fps)), "-i", "-",
    ]
    try:
        if audio and _write_wav(audio, tmp_audio := tempfile.mktemp(suffix=".wav")):
            base += ["-i", tmp_audio, "-c:a", _audio_codec(ext, effective),
                     "-shortest"]
        tail = _video_codec_args(ext, effective, crf)
        if ext in ("mp4", "mov"):
            tail += ["-movflags", "+faststart+use_metadata_tags"]
        meta = metadata_args(metadata)
        ok, err = _run_ffmpeg([*base, *tail, *meta, out_path], raw)
        if ok:
            return out_path, bool(meta)
        if meta:
            ok, err = _run_ffmpeg([*base, *tail, out_path], raw)
            if ok:
                return out_path, False
        raise RuntimeError(f"ffmpeg failed to encode video: {err}")
    finally:
        if tmp_audio and os.path.exists(tmp_audio):
            os.unlink(tmp_audio)


def write_video(
    images: Any,
    out_path: str,
    fps: float,
    audio: dict[str, Any] | None = None,
    crf: int = 18,
    codec: str = "auto",
    metadata: dict[str, str] | None = None,
) -> str:
    """Encode frames to out_path (.mp4/.webm/.mov); returns the path."""
    return write_video_detailed(images, out_path, fps, audio, crf, codec, metadata)[0]

def _probe_segment(ffmpeg: str, path: str) -> tuple[bool, float, int, int]:
    """(has_audio, fps, width, height) from `ffmpeg -i`; no ffprobe needed."""
    proc = subprocess.run([ffmpeg, "-hide_banner", "-i", path],
                          capture_output=True, text=True)
    text = proc.stderr or ""
    fps, width, height = 0.0, 0, 0
    for line in text.splitlines():
        if " Video:" in line:
            match = re.search(r"(\d+(?:\.\d+)?)\s*fps", line)
            if match:
                fps = float(match.group(1))
            size = re.search(r",\s*(\d+)x(\d+)(?:\s|,|\[)", line)
            if size:
                width, height = int(size.group(1)), int(size.group(2))
    return " Audio:" in text, fps, width, height


def merge_video_segments(
    segment_paths: list[str],
    out_path: str,
    drop_first_frame: bool = False,
    crf: int = 18,
    codec: str = "auto",
    audio_mode: str = "auto",
    metadata: dict[str, str] | None = None,
) -> str:
    """Concatenate saved segment clips into one complete video; returns path.

    Re-encodes with the concat filter (segments must share dimensions/fps,
    as one batch does). With drop_first_frame, the first frame of every
    segment after the first is dropped: in chained/next mode that frame
    duplicates the previous segment's last frame. Audio is kept only when
    every segment has an audio stream, trimmed by the same one frame.
    """
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError(
            "VideoSeq Saver needs ffmpeg to merge segments; install ffmpeg "
            "and make sure it is on PATH (or pip install imageio-ffmpeg)."
        )
    paths = [str(p) for p in segment_paths if str(p or "").strip()]
    if len(paths) < 2:
        raise ValueError("Merging needs at least two segment clips.")
    missing = [p for p in paths if not os.path.isfile(p)]
    if missing:
        raise FileNotFoundError(f"Segment clip missing: {missing[0]}")
    probes = [_probe_segment(ffmpeg, p) for p in paths]
    keep_audio = (str(audio_mode or "auto").lower() != "off"
                  and all(has_audio for has_audio, *_rest in probes))
    # Segments from one batch can still differ (chained canvas drift, an
    # older history clip, audio sample rate); concat rejects mismatched
    # inputs with an opaque encoder-EOF error, so normalize every segment
    # to the first segment's size/fps and 48 kHz stereo before concat.
    _a, first_fps, width, height = probes[0]
    target_fps = first_fps if first_fps > 0 else 24.0
    width -= width % 2
    height -= height % 2

    filters: list[str] = []
    concat_inputs: list[str] = []
    for i, (_has_audio, fps, _w, _h) in enumerate(probes):
        trim = "trim=start_frame=1," if drop_first_frame and i > 0 else ""
        scale = f"scale={width}:{height}:flags=lanczos," if width and height else ""
        filters.append(
            f"[{i}:v]{trim}setpts=PTS-STARTPTS,{scale}setsar=1,"
            f"fps={target_fps:g},format=yuv420p,settb=AVTB[v{i}]")
        concat_inputs.append(f"[v{i}]")
        if keep_audio:
            seg_fps = fps if fps > 0 else target_fps
            start = f"{1.0 / seg_fps:.6f}" if drop_first_frame and i > 0 else "0"
            filters.append(
                f"[{i}:a]atrim=start={start},asetpts=PTS-STARTPTS,"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}]")
            concat_inputs.append(f"[a{i}]")
    audio_out = "[aout]" if keep_audio else ""
    filters.append(
        f"{''.join(concat_inputs)}concat=n={len(paths)}:v=1:"
        f"a={1 if keep_audio else 0}[vout]{audio_out}"
    )
    ext = os.path.splitext(out_path)[1].lower().lstrip(".")
    effective = resolve_codec(ext, codec)
    cmd = [ffmpeg, "-y"]
    for path in paths:
        cmd += ["-i", path]
    cmd += ["-filter_complex", ";".join(filters), "-map", "[vout]"]
    if keep_audio:
        cmd += ["-map", "[aout]", "-c:a", _audio_codec(ext, effective)]
    cmd += _video_codec_args(ext, effective, crf)
    if ext in ("mp4", "mov"):
        cmd += ["-movflags", "+faststart+use_metadata_tags"]
    meta = metadata_args(metadata)
    ok, err = _run_ffmpeg([*cmd, *meta, out_path])
    if not ok and meta:
        ok, err = _run_ffmpeg([*cmd, out_path])
    if not ok:
        raise RuntimeError(f"ffmpeg failed to merge segments: {err}")
    return out_path
