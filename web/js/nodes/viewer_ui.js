// © 2027 Herman Kwan | Released under the MIT License
// web/js/nodes/viewer_ui.js
// View and UI layer for VideoSeqViewer (Stage + Filmstrip + A/B Wipe/Toggle + High-Res Zoom/Pan).
// @layer ui
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

import { createNodeUIDOMBox, VIEWER_INITIAL_HEIGHT, VIEWER_INITIAL_NODE_WIDTH } from "../core/dombox.js";
import { hasBothABInputsConnected } from "./viewer_inputs.js";

// --- Constants & Metadata ---

const STYLE_ID = "vseq-viewer-style";
const INITIAL_NODE_W = VIEWER_INITIAL_NODE_WIDTH;
const INITIAL_NODE_H = VIEWER_INITIAL_HEIGHT;
const MIN_ZOOM = 1;
const MAX_ZOOM = 12;
const PAN_DRAG_THRESHOLD_PX = 4;

const FLAG_META = {
  none: { label: "Flag", badge: "", title: "Flag: None (click to cycle)" },
  keep: { label: "Keep", badge: "K", badgeColor: "#2e8540", title: "Flag: Keep" },
  rework: { label: "Rework", badge: "RW", badgeColor: "#c27803", title: "Flag: Rework" },
  reject: { label: "Reject", badge: "X", badgeColor: "#c81e1e", title: "Flag: Reject" },
};

const PLAY_SVG = '<svg class="play-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

// --- Formatting & Connection Helpers ---

function formatFileSize(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatImageSpec(width, height, sizeBytes) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  const hasRes = Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
  const resText = hasRes ? `${Math.round(w)} x ${Math.round(h)} px` : "";
  const sizeText = formatFileSize(sizeBytes);
  if (resText && sizeText) return `${resText} | ${sizeText}`;
  if (resText) return resText;
  if (sizeText) return sizeText;
  return "";
}

// Stage corner label, for example "A: 1234 x 4567 px | 150 KB".
export function formatStageSpecLabel(side, width, height, sizeBytes) {
  const spec = formatImageSpec(width, height, sizeBytes);
  return spec ? `${side}: ${spec}` : "";
}

// Filmstrip thumbnail candidates in fallback order: A first, then B.
export function thumbCandidates(img) {
  const out = [];
  for (const raw of [img?.thumbUrl, img?.compareThumbUrl]) {
    const src = String(raw || "").trim();
    if (src && !out.includes(src)) out.push(src);
  }
  return out;
}

// The first candidate that has not failed; "" means show the placeholder.
export function resolveThumbSrc(candidates, failedSrcs) {
  const failed = failedSrcs instanceof Set ? failedSrcs : new Set(failedSrcs || []);
  return (candidates || []).find((src) => src && !failed.has(src)) || "";
}

export function cacheBustThumbSrc(src, token) {
  const clean = String(src || "");
  if (!clean) return "";
  return `${clean}${clean.includes("?") ? "&" : "?"}vseq_retry=${encodeURIComponent(String(token))}`;
}

// --- Video segments: one generated clip is one step, its frames are subs ---

// Group contiguous frames of the same step into one segment; the segment
// thumbnail is its first frame and playback runs startIndex..endIndex.
export function groupSegments(images) {
  const segments = [];
  const list = Array.isArray(images) ? images : [];
  for (let i = 0; i < list.length; i += 1) {
    const step = Math.max(1, Math.floor(Number(list[i]?.step) || i + 1));
    const last = segments[segments.length - 1];
    if (last && last.step === step && last.endIndex === i - 1) {
      last.endIndex = i;
      last.frameCount += 1;
    } else {
      segments.push({ step, startIndex: i, endIndex: i, frameCount: 1, first: list[i] });
    }
  }
  return segments;
}

export function segmentIndexForFrame(segments, frameIndex) {
  const idx = Math.max(0, Math.floor(Number(frameIndex) || 0));
  const found = (segments || []).findIndex(
    (seg) => idx >= seg.startIndex && idx <= seg.endIndex,
  );
  return found >= 0 ? found : 0;
}

// Duration at the current playback fps, for example "5.1s" or "12s".
export function formatSegmentDuration(frameCount, fps) {
  const frames = Math.max(0, Math.floor(Number(frameCount) || 0));
  const rate = Number(fps) > 0 ? Number(fps) : 16;
  const seconds = frames / rate;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

// Stage arrows reveal only near their own edge: the zone is 64px or
// 18% of the stage width, whichever is smaller, so the two zones never
// meet and the centre hover shows play/pause alone.
export function stageNavEdgeZone(x, width) {
  const w = Number(width) || 0;
  const px = Number(x);
  if (w <= 0 || !Number.isFinite(px)) return "";
  const zone = Math.min(64, w * 0.18);
  if (px < zone) return "left";
  if (px > w - zone) return "right";
  return "";
}

// Paging arrows follow segment position, not frame position: no left
// arrow on the first (or only) segment, no right arrow on the last
// (or when there is no segment), wherever the playhead sits inside it.
export function segmentArrowState(segmentCount, atSegment) {
  const count = Math.max(0, Math.floor(Number(segmentCount) || 0));
  const at = Math.floor(Number(atSegment) || 0);
  return {
    prevDisabled: !(count > 1 && at > 0),
    nextDisabled: !(count > 1 && at < count - 1),
  };
}

export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// --- Stylesheet Injection ---

function ensureViewerStyles() {
  if (typeof document === "undefined") return;
  let style = document.getElementById(STYLE_ID);
  if (style && style.dataset.vseqStyleReady === "1") return;
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.dataset.vseqStyleReady = "1";

  style.textContent = `
    .vseq-v-stage {
      position: relative;
      flex: 1 1 auto;
      min-width: 0;
      min-height: 60px;
      background: #2d2d2d;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      overscroll-behavior: contain;
    }
    .vseq-v-stage-inner {
      position: relative;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      overscroll-behavior: contain;
      cursor: grab;
      user-select: none;
    }
    .vseq-v-stage-inner.panning {
      cursor: grabbing;
    }
    .vseq-v-stage-inner.divider-hover,
    .vseq-v-stage-inner.divider-dragging {
      cursor: ew-resize;
    }
    .vseq-v-stage-box {
      position: relative;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      flex: 1 1 auto;
      overflow: hidden;
      contain: paint;
    }
    .vseq-v-img-layer {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      pointer-events: none;
      display: flex;
      align-items: center;
      justify-content: center;
      contain: paint;
    }
    .vseq-v-img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      object-fit: contain;
      display: block;
      /* Opaque stage-coloured box: the under-buffer can never peek
         through letterbox margins while the next frame paints. */
      background: #2d2d2d;
      -webkit-user-drag: none;
      image-rendering: auto;
      transform-origin: center center;
      will-change: transform;
      backface-visibility: hidden;
    }
    .vseq-v-wipe-overlay {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      pointer-events: none;
      clip-path: inset(0 0 0 50%);
    }
    .vseq-v-wipe-divider {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 50%;
      width: 14px;
      margin-left: -7px;
      background: transparent;
      cursor: ew-resize;
      z-index: 6;
      pointer-events: auto;
      user-select: none;
      touch-action: none;
    }
    .vseq-v-wipe-divider::before {
      content: "";
      position: absolute;
      top: 0;
      bottom: 0;
      left: 50%;
      width: 2px;
      transform: translateX(-50%);
      background: rgba(255, 255, 255, 0.92);
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.75);
      transition: background 0.12s ease;
    }
    .vseq-v-wipe-divider:hover::before,
    .vseq-v-wipe-divider.dragging::before {
      width: 3px;
      background: #4ea1ff;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.9);
    }
    .vseq-v-wipe-handle {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      padding: 2px 6px;
      border-radius: 10px;
      background: rgba(18, 18, 18, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.35);
      color: #f0f0f0;
      font-size: 10px;
      font-family: monospace;
      pointer-events: none;
      white-space: nowrap;
      flex: none;
    }
    .vseq-v-wipe-divider:hover .vseq-v-wipe-handle,
    .vseq-v-wipe-divider.dragging .vseq-v-wipe-handle {
      border-color: #4ea1ff;
      color: #ffffff;
    }
    .vseq-v-spec-label {
      position: absolute;
      bottom: 6px;
      z-index: 7;
      max-width: 48%;
      padding: 2px 6px;
      border-radius: 3px;
      background: rgba(0, 0, 0, 0.35);
      color: rgba(255, 255, 255, 0.72);
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      line-height: 1.25;
      letter-spacing: 0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      pointer-events: none;
      user-select: none;
      transform: none !important;
    }
    .vseq-v-spec-label.left {
      left: 8px;
      text-align: left;
    }
    .vseq-v-spec-label.right {
      right: 8px;
      text-align: right;
    }
    .vseq-v-zoom-pill {
      position: absolute;
      top: 8px;
      right: 8px;
      z-index: 8;
      display: none;
      align-items: center;
      gap: 4px;
      padding: 3px 9px;
      border-radius: 11px;
      border: 1px solid rgba(17, 17, 17, 0.24);
      background: rgba(255, 255, 255, 0.62);
      box-shadow: none;
      color: #111111;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      font-weight: 700;
      line-height: 1.2;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      user-select: none;
      pointer-events: auto;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .vseq-v-zoom-pill.with-new-pill {
      right: 92px;
    }
    .vseq-v-zoom-pill:hover {
      background: rgba(255, 255, 255, 0.82);
      border-color: rgba(17, 17, 17, 0.36);
      color: #000000;
    }
    .vseq-v-zoom-pill:active {
      background: rgba(240, 240, 240, 0.82);
    }
    .vseq-v-stage-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      z-index: 7;
      width: 30px;
      height: 44px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      background: rgba(20, 20, 20, 0.72);
      color: #eee;
      font-size: 18px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.14s ease, background 0.14s ease;
    }
    .vseq-v-stage-nav.prev { left: 8px; }
    .vseq-v-stage-nav.next { right: 8px; }
    /* Arrows are edge-zone only (JS toggles nav-left/nav-right on
       mousemove); centre hover shows play/pause alone. Hidden arrows
       must not swallow clicks meant for the stage. */
    .vseq-v-stage-nav.prev, .vseq-v-stage-nav.next { pointer-events: none; }
    .vseq-v-stage.nav-left .vseq-v-stage-nav.prev:not(:disabled),
    .vseq-v-stage.nav-right .vseq-v-stage-nav.next:not(:disabled) {
      opacity: 0.92; pointer-events: auto;
    }
    .vseq-v-stage-nav:hover:not(:disabled) {
      opacity: 1 !important;
      background: rgba(45, 45, 45, 0.9);
    }
    .vseq-v-stage-nav:disabled {
      opacity: 0 !important;
      pointer-events: none;
    }
    /* YouTube-style centre play/pause: large translucent black disc,
       white glyph, flashes on toggle then fades while playing. */
    .vseq-v-stage-nav.play {
      left: 50%; right: auto; top: 50%;
      transform: translate(-50%, -50%) scale(1);
      width: 96px; height: 96px; border-radius: 50%;
      border: none; background: rgba(0, 0, 0, 0.38);
      opacity: 0; z-index: 8; pointer-events: auto;
      transition: opacity 0.25s ease, transform 0.25s ease, background 0.14s ease;
    }
    .vseq-v-stage-nav.play svg { width: 46px; height: 46px; fill: rgba(255,255,255,0.92); display: block; }
    .vseq-v-stage-nav.play .play-glyph { transform: translateX(3px); }
    .vseq-v-stage:hover .vseq-v-stage-nav.play:not(:disabled) { opacity: 1; }
    .vseq-v-stage-nav.play:hover:not(:disabled) { background: rgba(0, 0, 0, 0.5); opacity: 1 !important; }
    .vseq-v-stage-nav.play:disabled { opacity: 0 !important; pointer-events: none; }
    /* Empty state (no segment yet): hover shows no controls at all. */
    .vseq-v-stage.empty .vseq-v-stage-nav,
    .vseq-v-stage.empty .vseq-v-sound-overlay,
    .vseq-v-stage.empty .vseq-v-zoom-pill { display: none !important; }
    .vseq-v-sound-overlay {
      position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%);
      z-index: 9; display: none; align-items: center; gap: 5px;
      opacity: 0; pointer-events: none; transition: opacity 0.14s ease;
      padding: 2px 7px; border-radius: 999px;
      background: rgba(0, 0, 0, 0.48); color: rgba(255, 255, 255, 0.78);
      /* Same 11px as the A:/B: spec label. */
      font-size: 11px; line-height: 1.25;
      font-variant-numeric: tabular-nums; user-select: none;
    }
    /* Volume control mirrors play/pause: hover-only, hides on leave.
       focus-within keeps it while dragging the slider. */
    .vseq-v-stage:hover .vseq-v-sound-overlay,
    .vseq-v-stage:focus-within .vseq-v-sound-overlay {
      opacity: 1; pointer-events: auto;
    }
    .vseq-v-sound-overlay.muted-only { padding: 3px; background: rgba(0, 0, 0, 0.42); }
    .vseq-v-sound-btn {
      border: 0; background: transparent; color: rgba(255, 255, 255, 0.78); cursor: pointer;
      padding: 0; display: flex; align-items: center; opacity: 0.95;
    }
    .vseq-v-sound-btn svg { width: 14px; height: 14px; fill: currentColor; }
    .vseq-v-sound-overlay.muted-only .vseq-v-sound-btn { opacity: 0.6; cursor: default; }
    /* Fine custom slider: thin translucent track, small soft thumb,
       semi-transparent (never solid white) so it stays quiet on video. */
    .vseq-v-sound-slider {
      -webkit-appearance: none; appearance: none;
      width: 54px; height: 14px; margin: 0; padding: 0;
      background: transparent; cursor: pointer;
    }
    .vseq-v-sound-slider::-webkit-slider-runnable-track {
      height: 3px; border-radius: 2px; background: rgba(255, 255, 255, 0.42);
    }
    .vseq-v-sound-slider::-webkit-slider-thumb {
      -webkit-appearance: none; appearance: none;
      width: 10px; height: 10px; margin-top: -3.5px; border-radius: 50%;
      border: 1px solid rgba(0, 0, 0, 0.35);
      background: rgba(255, 255, 255, 0.82);
    }
    .vseq-v-sound-slider::-moz-range-track {
      height: 3px; border-radius: 2px; background: rgba(255, 255, 255, 0.42);
    }
    .vseq-v-sound-slider::-moz-range-thumb {
      width: 9px; height: 9px; border-radius: 50%;
      border: 1px solid rgba(0, 0, 0, 0.35);
      background: rgba(255, 255, 255, 0.82);
    }
    .vseq-v-sound-time { white-space: nowrap; font-size: 11px; }
    .vseq-v-empty {
      color: #888;
      font-size: 12px;
      padding: 12px;
      text-align: center;
    }
    .vseq-v-new-pill {
      position: absolute;
      top: 8px;
      right: 8px;
      z-index: 7;
      background: #2b6cb0;
      color: #fff;
      border: 1px solid #63b3ed;
      border-radius: 12px;
      padding: 3px 9px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .vseq-v-filmstrip-wrap {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      background: #202121;
      border-top: 1px solid #303030;
      flex: 0 0 auto;
      overscroll-behavior: contain;
    }
    .vseq-v-nav-btn {
      flex: 0 0 22px;
      height: 40px;
      background: #2c2c2c;
      border: 1px solid #444;
      border-radius: 4px;
      color: #ccc;
      font-size: 14px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .vseq-v-nav-btn:disabled {
      /* First/only segment: no left arrow; last/none: no right arrow.
         visibility keeps the filmstrip layout from shifting. */
      visibility: hidden;
      pointer-events: none;
    }
    .vseq-v-filmstrip {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: row;
      align-items: center;
      gap: 5px;
      overflow-x: auto;
      overflow-y: hidden;
      padding: 2px 0;
      scrollbar-width: thin;
      overscroll-behavior: contain;
    }
    .vseq-v-thumb {
      position: relative;
      flex: 0 0 72px;
      width: 72px;
      height: 42px;
      border-radius: 4px;
      overflow: hidden;
      border: 2px solid transparent;
      background: #141414;
      cursor: pointer;
      padding: 0;
      box-sizing: border-box;
    }
    .vseq-v-thumb.active { border-color: #4ea1ff; }
    .vseq-v-thumb.playing { border-color: #4ea1ff; }
    .vseq-v-thumb-play {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -62%);
      width: 20px;
      height: 20px;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.55);
      color: #fff;
      font-size: 10px;
      line-height: 20px;
      text-align: center;
      pointer-events: none;
    }
    .vseq-v-thumb:hover .vseq-v-thumb-play { background: rgba(0, 0, 0, 0.8); }
    .vseq-v-thumb-meta {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      display: flex;
      justify-content: space-between;
      gap: 4px;
      padding: 1px 4px;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.78));
      color: #eee;
      font-size: 9px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      line-height: 1.3;
      white-space: nowrap;
      pointer-events: none;
    }
    .vseq-v-thumb.playing .vseq-v-thumb-meta { color: #9cc7f0; }
    .vseq-v-thumb img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      pointer-events: none;
    }
    .vseq-v-thumb-placeholder {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2px;
      color: #999;
      font-size: 8px;
      line-height: 1.2;
      text-align: center;
      pointer-events: none;
    }
    .vseq-v-thumb-flag {
      position: absolute;
      top: 2px;
      right: 2px;
      padding: 0 3px;
      border-radius: 3px;
      font-size: 9px;
      font-weight: 700;
      line-height: 13px;
      color: #fff;
      background: rgba(0, 0, 0, 0.75);
    }
    .vseq-v-info-text {
      flex: 1 1 auto;
      min-width: 24px;
      color: #bbb;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: color 0.14s ease;
    }
    .vseq-v-info-text:hover {
      color: #e6e6e6;
    }
    .vseq-v-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 0 0 auto;
    }
    .vseq-v-action-btn {
      background: #2f2f2f;
      border: 1px solid #4a4a4a;
      border-radius: 4px;
      color: #ddd;
      font-size: 11px;
      padding: 2px 6px;
      line-height: 1.25;
      cursor: pointer;
      white-space: nowrap;
    }
    .vseq-v-action-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .vseq-v-action-btn.active {
      border-color: #4a90d9;
      color: #9cc7f0;
      background: #283848;
    }
    .vseq-v-action-btn.locked {
      border-color: #eab308;
      color: #facc15;
      background: #3b3112;
      font-weight: 600;
    }
  `;
}

// --- Node UI Setup & Lifecycle ---

export function setupViewerUI(nodeType) {
  const origNodeCreated = nodeType.prototype.onNodeCreated;

  nodeType.prototype.onNodeCreated = function () {
    const ret = origNodeCreated ? origNodeCreated.apply(this, arguments) : undefined;
    const node = this;
    if (node._vseqViewerUiInitialized) return ret;
    node._vseqViewerUiInitialized = true;
    node._vseqViewerUiDisposed = false;

    ensureViewerStyles();

    // --- DOM Container & Stage Construction ---

    const { upperDOM, lowerDOM } = createNodeUIDOMBox(node, {
      widgetName: "vseq_viewer_dombox",
      initialWidth: INITIAL_NODE_W,
      initialHeight: INITIAL_NODE_H,
      upperDOM: { visible: true, flex: true },
      lowerDOM: { visible: true, flex: false },
      flushUpper: true,
      // A small stage plus filmstrip plus status bar need this floor.
      minHeight: 160,
    });

    const cleanupFns = [];

    const upperDOMStage = document.createElement("div");
    upperDOMStage.className = "vseq-v-stage empty";
    // Stage zoom owns wheel here so dombox panel scrolling never claims it.
    upperDOMStage.dataset.vseqWheelOwner = "1";

    const upperDOMStageInner = document.createElement("div");
    upperDOMStageInner.className = "vseq-v-stage-inner";

    const upperDOMStageBox = document.createElement("div");
    upperDOMStageBox.className = "vseq-v-stage-box";
    upperDOMStageBox.style.display = "none";

    // Stacked double buffer per side: the next frame loads into the back
    // <img> UNDER the painted front frame (visibility visible, lower
    // z-index), decodes there, and only then rises above it. The front
    // frame is never hidden and never re-sourced, so there is no paint
    // where the stage can blank or flash the stage background -- the old
    // visibility flip could, because a hidden element may not rasterize
    // its new bitmap before the flip in the Nodes 2.0 DOM.
    const makeImgPair = (alt) => {
      const els = [0, 1].map((i) => {
        const img = document.createElement("img");
        img.className = "vseq-v-img";
        img.decoding = "async";
        img.alt = alt;
        img.style.visibility = "hidden";
        img.style.zIndex = i === 0 ? "2" : "1";
        return img;
      });
      return { els, front: 0, src: "", pendingSrc: "", token: 0, failed: false };
    };
    const basePair = makeImgPair("Image A");
    const wipePair = makeImgPair("Image B");
    const frontImg = (pair) => pair.els[pair.front];
    // Playback DOM-write guards: assigning the same style/text still
    // invalidates layout in the host DOM, so only write on change.
    const setDisplay = (el, value) => {
      if (el.style.display !== value) el.style.display = value;
    };
    const setText = (el, value) => {
      if (el.textContent !== value) el.textContent = value;
    };
    const backImg = (pair) => pair.els[1 - pair.front];
    // Raise the back buffer above the front; the old front stays painted
    // underneath (it becomes the next back buffer), never hidden.
    const flipPair = (pair) => {
      pair.front = 1 - pair.front;
      pair.els.forEach((imgEl, i) => {
        imgEl.style.zIndex = i === pair.front ? "2" : "1";
        if (i === pair.front || imgEl.getAttribute("src")) {
          imgEl.style.visibility = "visible";
        }
        delete imgEl.dataset.vseqPendingFlip;
      });
      pair.src = pair.pendingSrc || frontImg(pair).getAttribute("src") || "";
      pair.pendingSrc = "";
    };
    // Flip only after the back element itself decoded and had two paint
    // opportunities under the front frame (double rAF).
    const scheduleFlip = (pair, token) => {
      const raf = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (fn) => setTimeout(fn, 16);
      raf(() => raf(() => {
        if (node._vseqViewerUiDisposed || pair.token !== token) return;
        flipPair(pair);
      }));
    };

    const upperDOMBaseLayer = document.createElement("div");
    upperDOMBaseLayer.className = "vseq-v-img-layer";
    upperDOMBaseLayer.append(...basePair.els);

    const upperDOMWipeOverlay = document.createElement("div");
    upperDOMWipeOverlay.className = "vseq-v-wipe-overlay";
    upperDOMWipeOverlay.style.display = "none";
    upperDOMWipeOverlay.append(...wipePair.els);

    upperDOMStageBox.append(upperDOMBaseLayer, upperDOMWipeOverlay);

    const upperDOMWipeDivider = document.createElement("div");
    upperDOMWipeDivider.className = "vseq-v-wipe-divider";
    upperDOMWipeDivider.style.display = "none";
    const upperDOMWipeHandle = document.createElement("div");
    upperDOMWipeHandle.className = "vseq-v-wipe-handle";
    upperDOMWipeHandle.textContent = "50%";
    upperDOMWipeDivider.appendChild(upperDOMWipeHandle);

    const upperDOMLeftSpecLabel = document.createElement("div");
    upperDOMLeftSpecLabel.className = "vseq-v-spec-label left";
    upperDOMLeftSpecLabel.style.display = "none";

    const upperDOMRightSpecLabel = document.createElement("div");
    upperDOMRightSpecLabel.className = "vseq-v-spec-label right";
    upperDOMRightSpecLabel.style.display = "none";

    const upperDOMZoomPill = document.createElement("button");
    upperDOMZoomPill.type = "button";
    upperDOMZoomPill.className = "vseq-v-zoom-pill";
    upperDOMZoomPill.title = "Click to reset zoom to 100%";

    const upperDOMStagePrevBtn = document.createElement("button");
    upperDOMStagePrevBtn.type = "button";
    upperDOMStagePrevBtn.className = "vseq-v-stage-nav prev";
    upperDOMStagePrevBtn.textContent = "‹";
    upperDOMStagePrevBtn.disabled = true;

    const upperDOMStageNextBtn = document.createElement("button");
    upperDOMStageNextBtn.type = "button";
    upperDOMStageNextBtn.className = "vseq-v-stage-nav next";
    upperDOMStageNextBtn.textContent = "›";
    upperDOMStageNextBtn.disabled = true;

    const upperDOMPlayBtn = document.createElement("button");
    upperDOMPlayBtn.type = "button";
    upperDOMPlayBtn.className = "vseq-v-stage-nav play";
    upperDOMPlayBtn.innerHTML = PLAY_SVG;
    upperDOMPlayBtn.title = "Play/pause clip frames";
    upperDOMPlayBtn.disabled = true;

    // Sound lives on the preview: muted icon only when the segment has
    // no audio; speaker + volume slider + time when it does.
    const soundOverlay = document.createElement("div");
    soundOverlay.className = "vseq-v-sound-overlay";
    const soundBtn = document.createElement("button");
    soundBtn.type = "button";
    soundBtn.className = "vseq-v-sound-btn";
    const soundSlider = document.createElement("input");
    soundSlider.type = "range"; soundSlider.min = "0"; soundSlider.max = "1";
    soundSlider.step = "0.01"; soundSlider.className = "vseq-v-sound-slider";
    soundSlider.title = "Volume";
    const soundTime = document.createElement("span");
    soundTime.className = "vseq-v-sound-time";
    soundOverlay.append(soundBtn, soundSlider, soundTime);
    for (const ev of ["click", "pointerdown", "wheel", "contextmenu"]) {
      soundOverlay.addEventListener(ev, (e) => e.stopPropagation());
    }

    const upperDOMEmptyLabel = document.createElement("div");
    upperDOMEmptyLabel.className = "vseq-v-empty";
    upperDOMEmptyLabel.textContent = "Waiting for video segments...";

    const upperDOMNewFrameBtn = document.createElement("button");
    upperDOMNewFrameBtn.type = "button";
    upperDOMNewFrameBtn.className = "vseq-v-new-pill";
    upperDOMNewFrameBtn.textContent = "New frame ↓";
    upperDOMNewFrameBtn.style.display = "none";

    upperDOMStageInner.append(upperDOMStageBox, upperDOMWipeDivider, upperDOMEmptyLabel);
    upperDOMStage.append(
      upperDOMStageInner,
      upperDOMLeftSpecLabel,
      upperDOMRightSpecLabel,
      upperDOMZoomPill,
      upperDOMStagePrevBtn,
      upperDOMStageNextBtn,
      upperDOMPlayBtn,
      upperDOMNewFrameBtn,
      soundOverlay,
    );

    // --- Filmstrip & Footer Controls Construction ---

    const upperDOMFilmstripWrap = document.createElement("div");
    upperDOMFilmstripWrap.className = "vseq-v-filmstrip-wrap";
    // Filmstrip horizontal wheel owns its area for the same reason as the stage.
    upperDOMFilmstripWrap.dataset.vseqWheelOwner = "1";

    const upperDOMPrevBtn = document.createElement("button");
    upperDOMPrevBtn.type = "button";
    upperDOMPrevBtn.className = "vseq-v-nav-btn";
    upperDOMPrevBtn.textContent = "‹";

    const upperDOMFilmstrip = document.createElement("div");
    upperDOMFilmstrip.className = "vseq-v-filmstrip";

    const scrollFilmstripByWheel = (e) => {
      if (node._vseqViewerUiDisposed) return false;
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      if (upperDOMFilmstrip.scrollWidth > upperDOMFilmstrip.clientWidth) {
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        upperDOMFilmstrip.scrollLeft += delta;
      }
      return true;
    };

    const onFilmstripWheel = (e) => {
      scrollFilmstripByWheel(e);
    };

    const isPointInFilmstripArea = (clientX, clientY) => {
      const rect = upperDOMFilmstripWrap.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      return (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      );
    };

    upperDOMFilmstripWrap.addEventListener("wheel", onFilmstripWheel, {
      passive: false,
      capture: true,
    });
    upperDOMFilmstrip.addEventListener("wheel", onFilmstripWheel, {
      passive: false,
      capture: true,
    });
    cleanupFns.push(() => {
      upperDOMFilmstripWrap.removeEventListener("wheel", onFilmstripWheel, { capture: true });
      upperDOMFilmstrip.removeEventListener("wheel", onFilmstripWheel, { capture: true });
    });

    const upperDOMNextBtn = document.createElement("button");
    upperDOMNextBtn.type = "button";
    upperDOMNextBtn.className = "vseq-v-nav-btn";
    upperDOMNextBtn.textContent = "›";

    upperDOMFilmstripWrap.append(upperDOMPrevBtn, upperDOMFilmstrip, upperDOMNextBtn);
    upperDOM.append(upperDOMStage, upperDOMFilmstripWrap);

    const lowerDOMInfoText = document.createElement("div");
    lowerDOMInfoText.className = "vseq-v-info-text";
    lowerDOMInfoText.textContent = "No segment";

    const lowerDOMActionsWrap = document.createElement("div");
    lowerDOMActionsWrap.className = "vseq-v-actions";

    const lowerDOMCompareBtn = document.createElement("button");
    lowerDOMCompareBtn.type = "button";
    lowerDOMCompareBtn.className = "vseq-v-action-btn";
    lowerDOMCompareBtn.textContent = "A/B: Off";
    lowerDOMCompareBtn.disabled = true;

    const lowerDOMFlagBtn = document.createElement("button");
    lowerDOMFlagBtn.type = "button";
    lowerDOMFlagBtn.className = "vseq-v-action-btn";
    lowerDOMFlagBtn.textContent = "Flag";

    const lowerDOMFollowBtn = document.createElement("button");
    lowerDOMFollowBtn.type = "button";
    lowerDOMFollowBtn.className = "vseq-v-action-btn active";
    lowerDOMFollowBtn.textContent = "Follow";

    lowerDOMActionsWrap.append(lowerDOMCompareBtn, lowerDOMFlagBtn, lowerDOMFollowBtn);
    lowerDOM.append(lowerDOMInfoText, lowerDOMActionsWrap);

    // --- Internal View State & Transform Helpers ---

    let currentState = {
      images: [],
      currentIndex: 0,
      userLocked: false,
      hasUnseenNewFrame: false,
      compareMode: "off",
      splitRatio: 0.5,
      toggleShowCompareB: false,
      isCheckpointResume: false,
      checkpointResumed: false,
      checkpointId: "",
      resumeStep: null,
      isCleared: false,
      emptyText: "",
      zoom: 1,
      panX: 0,
      panY: 0,
    };

    let draggingWipe = false;
    let draggingPan = false;
    let panMoved = false;
    let suppressNextClick = false;
    let panStartClientX = 0;
    let panStartClientY = 0;
    let panOriginX = 0;
    let panOriginY = 0;
    let rafId = null;
    const thumbCards = [];

    const clampZoom = (z) => {
      const n = Number(z);
      if (!Number.isFinite(n) || n <= 1) return MIN_ZOOM;
      return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, n));
    };

    const getZoomPercent = () => Math.round(clampZoom(currentState.zoom) * 100);

    const isZoomedIn = () => getZoomPercent() > 100;

    const syncZoomPillVisual = () => {
      const hasImages = Array.isArray(currentState.images) && currentState.images.length > 0;
      const showPill = hasImages && !currentState.isCleared && isZoomedIn();
      const hasNewPill = Boolean(currentState.userLocked && currentState.hasUnseenNewFrame);
      const key = showPill ? `${getZoomPercent()}%|${hasNewPill}` : "";
      if (syncZoomPillVisual._last === key) return;
      syncZoomPillVisual._last = key;
      if (!showPill) {
        setDisplay(upperDOMZoomPill, "none");
        upperDOMZoomPill.classList.remove("with-new-pill");
        return;
      }
      upperDOMZoomPill.classList.toggle("with-new-pill", hasNewPill);
      setText(upperDOMZoomPill, `${getZoomPercent()}%`);
      setDisplay(upperDOMZoomPill, "inline-flex");
    };

    const setDividerHoverVisual = (hovered) => {
      const h = Boolean(hovered);
      upperDOMStageInner.classList.toggle("divider-hover", h && !draggingWipe);
      node.onDividerHoverChange?.(h);
    };

    const applyTransformVisual = () => {
      const z = clampZoom(currentState.zoom);
      const zoomed = z > 1.0001;
      const px = zoomed ? Number(currentState.panX) || 0 : 0;
      const py = zoomed ? Number(currentState.panY) || 0 : 0;
      currentState.zoom = z;
      currentState.panX = px;
      currentState.panY = py;
      const transformStr = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) scale(${z.toFixed(3)}) translateZ(0)`;
      if (applyTransformVisual._last !== transformStr) {
        applyTransformVisual._last = transformStr;
        for (const imgEl of [...basePair.els, ...wipePair.els]) {
          imgEl.style.setProperty("transform", transformStr, "important");
        }
      }
      syncZoomPillVisual();
    };

    const resetViewTransform = () => {
      currentState.zoom = 1;
      currentState.panX = 0;
      currentState.panY = 0;
      if (node._viewerState) {
        node._viewerState.zoom = 1;
        node._viewerState.panX = 0;
        node._viewerState.panY = 0;
      }
      applyTransformVisual();
    };

    const cancelPendingFrame = () => {
      if (rafId == null) return;
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      } else {
        clearTimeout(rafId);
      }
      rafId = null;
    };

    node._vseqCancelViewerRaf = () => {
      draggingWipe = false;
      draggingPan = false;
      panMoved = false;
      upperDOMStageInner.classList.remove("panning", "divider-hover", "divider-dragging");
      upperDOMWipeDivider.classList.remove("dragging");
      cancelPendingFrame();
    };

    const updateSplitVisual = (ratio) => {
      const num = Number(ratio);
      const clamped = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0.5;
      const pct = (clamped * 100).toFixed(1);
      if (updateSplitVisual._last === pct) return;
      updateSplitVisual._last = pct;
      upperDOMWipeOverlay.style.clipPath = `inset(0 0 0 ${pct}%)`;
      upperDOMWipeDivider.style.left = `${pct}%`;
      upperDOMWipeHandle.textContent = `${Math.round(clamped * 100)}%`;
    };

    // --- Pointer, Wheel & Action Event Bindings ---

    const getRatioFromEvent = (e) => {
      const rect = upperDOMStageInner.getBoundingClientRect();
      if (!rect || rect.width <= 0) return 0.5;
      return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    };

    const onWipePointerEnter = () => {
      if (node._vseqViewerUiDisposed) return;
      setDividerHoverVisual(true);
    };

    const onWipePointerLeave = () => {
      if (node._vseqViewerUiDisposed || draggingWipe) return;
      setDividerHoverVisual(false);
    };

    const onWipePointerDown = (e) => {
      if (node._vseqViewerUiDisposed) return;
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      draggingWipe = true;
      setDividerHoverVisual(true);
      upperDOMWipeDivider.classList.add("dragging");
      upperDOMStageInner.classList.add("divider-dragging");
      const ratio = getRatioFromEvent(e);
      currentState.splitRatio = ratio;
      updateSplitVisual(ratio);
      node.onDividerDragStart?.(ratio, e.button);
      node.onSplitRatioChange?.(ratio);
      upperDOMWipeDivider.setPointerCapture?.(e.pointerId);
    };

    const onStagePointerDown = (e) => {
      if (node._vseqViewerUiDisposed || draggingWipe) return;
      if (e.button !== 0) return;
      if (!(currentState.images && currentState.images.length > 0)) return;
      e.stopPropagation();
      draggingPan = true;
      panMoved = false;
      panStartClientX = e.clientX;
      panStartClientY = e.clientY;
      panOriginX = Number(currentState.panX) || 0;
      panOriginY = Number(currentState.panY) || 0;
      upperDOMStageInner.classList.add("panning");
      upperDOMStageInner.setPointerCapture?.(e.pointerId);
    };

    const onStagePointerMove = (e) => {
      if (node._vseqViewerUiDisposed) return;
      if (draggingWipe) {
        if ((e.buttons & 1) === 0) {
          endPointerInteractions(e);
          return;
        }
        e.stopPropagation();
        const ratio = getRatioFromEvent(e);
        currentState.splitRatio = ratio;
        updateSplitVisual(ratio);
        node.onDividerDragMove?.(ratio, e.buttons);
        node.onSplitRatioChange?.(ratio);
        return;
      }
      if (draggingPan) {
        e.stopPropagation();
        const dx = e.clientX - panStartClientX;
        const dy = e.clientY - panStartClientY;
        if (!panMoved && Math.hypot(dx, dy) >= PAN_DRAG_THRESHOLD_PX) {
          panMoved = true;
        }
        if (panMoved) {
          const z = clampZoom(currentState.zoom);
          if (z > 1.0001) {
            currentState.panX = panOriginX + dx;
            currentState.panY = panOriginY + dy;
            if (node._viewerState) {
              node._viewerState.zoom = z;
              node._viewerState.panX = currentState.panX;
              node._viewerState.panY = currentState.panY;
            }
            applyTransformVisual();
          }
        }
      }
    };

    const endPointerInteractions = (e) => {
      if (draggingWipe) {
        const ratio =
          e && typeof e.clientX === "number" ? getRatioFromEvent(e) : currentState.splitRatio;
        draggingWipe = false;
        upperDOMWipeDivider.classList.remove("dragging");
        upperDOMStageInner.classList.remove("divider-dragging");
        suppressNextClick = true;
        node.onDividerDragEnd?.(ratio);
        try {
          if (e?.pointerId != null) upperDOMWipeDivider.releasePointerCapture?.(e.pointerId);
        } catch (_) {}
      }
      if (draggingPan) {
        draggingPan = false;
        upperDOMStageInner.classList.remove("panning");
        if (panMoved) {
          suppressNextClick = true;
        }
        panMoved = false;
        try {
          if (e?.pointerId != null) upperDOMStageInner.releasePointerCapture?.(e.pointerId);
        } catch (_) {}
      }
    };

    upperDOMWipeDivider.addEventListener("pointerenter", onWipePointerEnter);
    upperDOMWipeDivider.addEventListener("pointerleave", onWipePointerLeave);
    upperDOMWipeDivider.addEventListener("pointerdown", onWipePointerDown);
    upperDOMStageInner.addEventListener("pointerdown", onStagePointerDown);
    upperDOMStageInner.addEventListener("pointermove", onStagePointerMove);
    upperDOMWipeDivider.addEventListener("pointerup", endPointerInteractions);
    upperDOMWipeDivider.addEventListener("pointercancel", endPointerInteractions);
    upperDOMStageInner.addEventListener("pointerup", endPointerInteractions);
    upperDOMStageInner.addEventListener("pointercancel", endPointerInteractions);
    cleanupFns.push(() => {
      upperDOMWipeDivider.removeEventListener("pointerenter", onWipePointerEnter);
      upperDOMWipeDivider.removeEventListener("pointerleave", onWipePointerLeave);
      upperDOMWipeDivider.removeEventListener("pointerdown", onWipePointerDown);
      upperDOMStageInner.removeEventListener("pointerdown", onStagePointerDown);
      upperDOMStageInner.removeEventListener("pointermove", onStagePointerMove);
      upperDOMWipeDivider.removeEventListener("pointerup", endPointerInteractions);
      upperDOMWipeDivider.removeEventListener("pointercancel", endPointerInteractions);
      upperDOMStageInner.removeEventListener("pointerup", endPointerInteractions);
      upperDOMStageInner.removeEventListener("pointercancel", endPointerInteractions);
    });

    const onStageWheel = (e) => {
      if (node._vseqViewerUiDisposed) return;
      if (isPointInFilmstripArea(e.clientX, e.clientY)) {
        scrollFilmstripByWheel(e);
        return;
      }
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();

      if (!(currentState.images && currentState.images.length > 0)) return;
      if (draggingWipe) return;

      const prevZoom = clampZoom(currentState.zoom);
      let nextZoom = prevZoom;
      if (e.deltaY < 0) {
        nextZoom = clampZoom(prevZoom * 1.15);
      } else if (e.deltaY > 0) {
        nextZoom = prevZoom <= 1.001 ? MIN_ZOOM : clampZoom(prevZoom / 1.15);
        if (Math.round(nextZoom * 100) <= 100) {
          nextZoom = MIN_ZOOM;
        }
      }
      if (Math.abs(nextZoom - prevZoom) < 0.0005 && nextZoom === prevZoom) return;

      const rect = upperDOMStageInner.getBoundingClientRect();
      const cx = rect && rect.width > 0 ? rect.left + rect.width / 2 : e.clientX;
      const cy = rect && rect.height > 0 ? rect.top + rect.height / 2 : e.clientY;
      const ox = e.clientX - cx;
      const oy = e.clientY - cy;

      const prevPanX = Number(currentState.panX) || 0;
      const prevPanY = Number(currentState.panY) || 0;
      const ratio = nextZoom / prevZoom;

      currentState.zoom = nextZoom;
      if (nextZoom <= MIN_ZOOM + 0.0001) {
        currentState.zoom = MIN_ZOOM;
        currentState.panX = 0;
        currentState.panY = 0;
      } else {
        currentState.panX = ox - (ox - prevPanX) * ratio;
        currentState.panY = oy - (oy - prevPanY) * ratio;
      }
      if (node._viewerState) {
        node._viewerState.zoom = currentState.zoom;
        node._viewerState.panX = currentState.panX;
        node._viewerState.panY = currentState.panY;
      }
      applyTransformVisual();
    };

    const onWindowWheelGuard = (e) => {
      if (node._vseqViewerUiDisposed) return;
      if (isPointInFilmstripArea(e.clientX, e.clientY)) {
        scrollFilmstripByWheel(e);
        return;
      }
      if (!(currentState.images && currentState.images.length > 0)) return;
      const rect = upperDOMStage.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) return;
      onStageWheel(e);
    };

    // Edge-zone reveal for the stage arrows; leaving clears both.
    const onStageMouseMove = (e) => {
      if (node._vseqViewerUiDisposed) return;
      const rect = upperDOMStage.getBoundingClientRect();
      const zone = stageNavEdgeZone(e.clientX - rect.left, rect.width);
      upperDOMStage.classList.toggle("nav-left", zone === "left");
      upperDOMStage.classList.toggle("nav-right", zone === "right");
    };
    const onStageMouseLeave = () => {
      upperDOMStage.classList.remove("nav-left", "nav-right");
    };
    upperDOMStage.addEventListener("mousemove", onStageMouseMove);
    upperDOMStage.addEventListener("mouseleave", onStageMouseLeave);
    cleanupFns.push(() => {
      upperDOMStage.removeEventListener("mousemove", onStageMouseMove);
      upperDOMStage.removeEventListener("mouseleave", onStageMouseLeave);
    });
    upperDOMStage.addEventListener("wheel", onStageWheel, { passive: false, capture: true });
    upperDOMStageInner.addEventListener("wheel", onStageWheel, { passive: false, capture: true });
    if (typeof window !== "undefined") {
      window.addEventListener("wheel", onWindowWheelGuard, { passive: false, capture: true });
    }
    cleanupFns.push(() => {
      upperDOMStage.removeEventListener("wheel", onStageWheel, { capture: true });
      upperDOMStageInner.removeEventListener("wheel", onStageWheel, { capture: true });
      if (typeof window !== "undefined") {
        window.removeEventListener("wheel", onWindowWheelGuard, { capture: true });
      }
    });

    const onZoomPillClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      e.preventDefault();
      resetViewTransform();
      node._persistViewerSnapshot?.();
    };

    const onStageDblClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      resetViewTransform();
    };

    const onStageClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (!draggingWipe && currentState.compareMode === "toggle") {
        node.onToggleCompareSide?.();
      }
    };

    const onNewFrameClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      node.onJumpToLatest?.();
    };

    upperDOMZoomPill.addEventListener("click", onZoomPillClick);
    upperDOMStageInner.addEventListener("dblclick", onStageDblClick);
    upperDOMStageInner.addEventListener("click", onStageClick);
    upperDOMNewFrameBtn.addEventListener("click", onNewFrameClick);
    cleanupFns.push(() => {
      upperDOMZoomPill.removeEventListener("click", onZoomPillClick);
      upperDOMStageInner.removeEventListener("dblclick", onStageDblClick);
      upperDOMStageInner.removeEventListener("click", onStageClick);
      upperDOMNewFrameBtn.removeEventListener("click", onNewFrameClick);
    });

    const triggerPrev = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      stopPlay();
      node.onPrevImage?.();
    };
    const triggerNext = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      stopPlay();
      node.onNextImage?.();
    };
    // Filmstrip arrows jump between segments, stage arrows step one frame.
    const triggerPrevSegment = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      stopPlay();
      const segments = groupSegments(currentState.images || []);
      const at = segmentIndexForFrame(segments, liveIndex());
      const target = segments[Math.max(0, at - 1)];
      if (target) node.onThumbnailSelected?.(target.startIndex);
    };
    const triggerNextSegment = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      stopPlay();
      const segments = groupSegments(currentState.images || []);
      const at = segmentIndexForFrame(segments, liveIndex());
      const target = segments[Math.min(segments.length - 1, at + 1)];
      if (target) node.onThumbnailSelected?.(target.startIndex);
    };

    // Synchronized A/B playback: one shared frame index advances both
    // sides together (wipe/toggle stay in sync). Right-click cycles fps;
    // until then the segment's native frame rate is used. Playback is
    // segment-aware: a filmstrip click plays only that segment and stops
    // on its last frame; the stage button plays current + subsequent
    // segments continuously, and clicking it during single-segment
    // playback upgrades to continuous from the current frame. The
    // segment soundtrack (H3 etc.) plays in sync, seeking on segment
    // change and correcting drift; preview overlay controls it.
    let playTimer = null;
    let playFlashTimer = null;
    const setPlayOverlay = (playing, flash = false) => {
      upperDOMPlayBtn.innerHTML = playing ? PAUSE_SVG : PLAY_SVG;
      upperDOMPlayBtn.classList.toggle("playing", playing);
      upperDOMPlayBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
      if (playFlashTimer) clearTimeout(playFlashTimer);
      if (flash) {
        upperDOMPlayBtn.classList.add("flash");
        playFlashTimer = setTimeout(() => upperDOMPlayBtn.classList.remove("flash"), 520);
      } else upperDOMPlayBtn.classList.remove("flash");
    };
    let playFps = 16;
    let playFpsManual = false;
    let playEndIndex = -1;
    let playingSegmentKey = "";
    let playMode = ""; // "single" (filmstrip) | "continuous" (stage)
    let playStartIndex = 0;
    let playStartedAt = 0;
    const liveIndex = () =>
      Math.max(0, Math.floor(Number(node._viewerState?.currentIndex ?? currentState.currentIndex) || 0));
    let syncingFilmstrip = false;
    const refreshPlayingVisual = () => {
      // syncFilmstrip is defined below; by call time it exists.
      if (syncingFilmstrip) return;
      syncFilmstrip(currentState.images || [], currentState.currentIndex || 0);
    };

    const segmentAt = (idx) => {
      const segments = groupSegments(currentState.images || []);
      return segments[segmentIndexForFrame(segments, idx)] || null;
    };
    const nativeFpsAt = (idx) => {
      const rate = Number(currentState.images?.[idx]?.frameRate);
      return rate > 0 ? Math.max(1, Math.min(60, rate)) : 0;
    };

    // --- Segment audio ---
    const audioEl = typeof Audio !== "undefined" ? new Audio() : null;
    if (audioEl) audioEl.preload = "auto";
    let soundOn = node.properties?.viewerSound !== false;
    let volume = Math.max(0, Math.min(1, Number(node.properties?.viewerVolume ?? 1) || 0));
    if (audioEl) audioEl.volume = volume;
    let audioSegmentKey = "";
    const SPEAKER = '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16 8.8a4.5 4.5 0 0 1 0 6.4l-1-1.2a3 3 0 0 0 0-4l1-1.2zm2.5-2.3a8 8 0 0 1 0 11l-1.1-1.2a6.5 6.5 0 0 0 0-8.6l1.1-1.2z"/></svg>';
    const MUTED = '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.5 9.5l5 5m0-5l-5 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>';
    const syncSoundOverlay = (idx = liveIndex()) => {
      const item = currentState.images?.[idx];
      const segment = segmentAt(idx);
      if (!item || !segment || currentState.isCleared) { setDisplay(soundOverlay, "none"); return; }
      const hasAudio = Boolean(item.audioUrl || segment.first?.audioUrl);
      setDisplay(soundOverlay, "flex");
      if (soundOverlay.classList.contains("muted-only") !== !hasAudio) {
        soundOverlay.classList.toggle("muted-only", !hasAudio);
      }
      const audible = hasAudio && soundOn && volume > 0;
      const icon = audible ? SPEAKER : MUTED;
      if (soundBtn.innerHTML !== icon) soundBtn.innerHTML = icon;
      const btnTitle = !hasAudio ? "No audio" : audible ? "Mute" : "Unmute";
      if (soundBtn.title !== btnTitle) soundBtn.title = btnTitle;
      setDisplay(soundSlider, hasAudio ? "" : "none");
      setDisplay(soundTime, hasAudio ? "" : "none");
      if (hasAudio) {
        const sliderValue = String(soundOn ? volume : 0);
        if (soundSlider.value !== sliderValue && document.activeElement !== soundSlider) soundSlider.value = sliderValue;
        const fps = nativeFpsAt(idx) || playFps || 16;
        const timeText = `${formatClock((idx - segment.startIndex) / fps)} / ${formatClock(segment.frameCount / fps)}`;
        setText(soundTime, timeText);
      }
    };
    const stopAudio = () => {
      audioSegmentKey = "";
      if (audioEl && !audioEl.paused) audioEl.pause();
    };
    // Point the soundtrack at the segment under idx, seeked to that frame.
    const syncAudio = (idx, { forceSeek = false } = {}) => {
      if (!audioEl || !soundOn) { stopAudio(); return; }
      const item = currentState.images?.[idx];
      const segment = segmentAt(idx);
      const url = item?.audioUrl || segment?.first?.audioUrl || "";
      if (!url || !segment) { stopAudio(); return; }
      const key = `${segment.step}:${segment.startIndex}`;
      const nativeFps = nativeFpsAt(idx) || playFps;
      const expected = Math.max(0, idx - segment.startIndex) / nativeFps;
      if (audioSegmentKey !== key || audioEl.dataset.vseqSrc !== url) {
        audioSegmentKey = key;
        audioEl.dataset.vseqSrc = url;
        audioEl.src = url;
        audioEl.currentTime = expected;
      } else if (forceSeek || Math.abs(audioEl.currentTime - expected) > 0.35) {
        audioEl.currentTime = expected;
      }
      // A manual fps override speeds/slows the soundtrack with the frames.
      audioEl.volume = volume;
      audioEl.playbackRate = Math.max(0.25, Math.min(4, playFps / nativeFps));
      if (audioEl.paused) audioEl.play().catch(() => {});
    };
    const onSoundClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      const item = currentState.images?.[liveIndex()];
      if (!item?.audioUrl && !segmentAt(liveIndex())?.first?.audioUrl) return;
      soundOn = !(soundOn && volume > 0);
      if (soundOn && volume === 0) volume = 1;
      if (node.properties) { node.properties.viewerSound = soundOn; node.properties.viewerVolume = volume; }
      if (audioEl) audioEl.volume = volume;
      syncSoundOverlay();
      if (!soundOn) stopAudio();
      else if (playTimer) syncAudio(liveIndex(), { forceSeek: true });
    };
    const onVolumeInput = (e) => {
      e.stopPropagation();
      volume = Math.max(0, Math.min(1, Number(soundSlider.value) || 0));
      soundOn = volume > 0;
      if (node.properties) { node.properties.viewerSound = soundOn; node.properties.viewerVolume = volume; }
      if (audioEl) audioEl.volume = volume;
      syncSoundOverlay();
      if (!soundOn) stopAudio();
      else if (playTimer && audioEl?.paused) syncAudio(liveIndex(), { forceSeek: true });
    };
    soundBtn.addEventListener("click", onSoundClick);
    soundSlider.addEventListener("input", onVolumeInput);
    cleanupFns.push(() => {
      soundBtn.removeEventListener("click", onSoundClick);
      soundSlider.removeEventListener("input", onVolumeInput);
      stopAudio();
      if (audioEl) audioEl.removeAttribute("src");
    });

    const stopPlay = () => {
      if (playTimer) clearInterval(playTimer);
      const wasPlaying = Boolean(playTimer);
      playTimer = null;
      playEndIndex = -1;
      playingSegmentKey = "";
      playMode = "";
      setPlayOverlay(false, wasPlaying);
      stopAudio();
      if (wasPlaying && !node._vseqViewerUiDisposed) {
        // Playback ticks skip snapshot writes; persist the resting frame.
        node._persistViewerSnapshot?.({ immediateRemote: true });
        refreshPlayingVisual();
        // renderInfoBox is defined below; by call time it exists. The
        // playback fast path skipped it, so nav disabled state and the
        // info line refresh once here at the resting frame.
        renderInfoBox();
      }
    };
    const startPlay = (endIndex, segmentKey = "", mode = segmentKey ? "single" : "continuous") => {
      stopPlay();
      if (liveIndex() >= endIndex) return;
      if (!playFpsManual) {
        const native = nativeFpsAt(liveIndex());
        if (native) playFps = native;
      }
      playEndIndex = endIndex;
      playingSegmentKey = segmentKey;
      playMode = mode;
      playStartIndex = liveIndex();
      playStartedAt = performance.now();
      setPlayOverlay(true, true);
      preloadAhead(currentState.images || [], liveIndex(),
        Boolean(currentState.images?.[liveIndex()]?.compareUrl));
      syncAudio(liveIndex(), { forceSeek: true });
      playTimer = setInterval(() => {
        if (node._vseqViewerUiDisposed) { stopPlay(); return; }
        if (liveIndex() >= playEndIndex) { stopPlay(); return; }
        // Clock-driven target: a slow tick skips ahead instead of
        // drifting ever later against the soundtrack.
        const elapsed = (performance.now() - playStartedAt) / 1000;
        const target = Math.min(
          playEndIndex,
          playStartIndex + Math.max(1, Math.floor(elapsed * playFps)),
        );
        if (target > liveIndex()) {
          if (node.onPlaybackAdvance) node.onPlaybackAdvance(target);
          else node.onNextImage?.();
          syncAudio(liveIndex());
        }
        if (liveIndex() >= playEndIndex) stopPlay();
      }, Math.max(10, 1000 / playFps));
      refreshPlayingVisual();
    };
    // Clicking a segment selects its first frame and plays it; clicking the
    // playing segment pauses in place.
    const playSegment = (segment) => {
      const key = `${segment.step}:${segment.startIndex}`;
      if (playTimer && playingSegmentKey === key) { stopPlay(); return; }
      node.onThumbnailSelected?.(segment.startIndex);
      startPlay(segment.endIndex, key);
    };
    upperDOMPlayBtn.title = "Play/Pause (right-click: 16/24/8 fps)";
    upperDOMPlayBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      playFpsManual = true;
      playFps = playFps === 16 ? 24 : playFps === 24 ? 8 : 16;
      upperDOMPlayBtn.title = `Play/Pause at ${playFps} fps (right-click cycles)`;
      if (playTimer) {
        const end = playEndIndex;
        const key = playingSegmentKey;
        const mode = playMode;
        startPlay(end, key, mode);
      } else {
        refreshPlayingVisual();
      }
    });
    const onPlayClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      const total = (currentState.images || []).length;
      if (total < 2) return;
      // Stage rule: continuous current + subsequent segments. During
      // filmstrip single-segment playback a stage click upgrades to
      // continuous from here instead of pausing; during continuous
      // playback it pauses.
      if (playTimer && playMode === "continuous") { stopPlay(); return; }
      if (liveIndex() >= total - 1) node.onThumbnailSelected?.(0);
      startPlay(total - 1, "", "continuous");
    };
    upperDOMPlayBtn.addEventListener("click", onPlayClick);
    cleanupFns.push(() => {
      stopPlay();
      upperDOMPlayBtn.removeEventListener("click", onPlayClick);
    });

    upperDOMStagePrevBtn.addEventListener("click", triggerPrev);
    upperDOMStageNextBtn.addEventListener("click", triggerNext);
    upperDOMPrevBtn.addEventListener("click", triggerPrevSegment);
    upperDOMNextBtn.addEventListener("click", triggerNextSegment);
    cleanupFns.push(() => {
      upperDOMStagePrevBtn.removeEventListener("click", triggerPrev);
      upperDOMStageNextBtn.removeEventListener("click", triggerNext);
      upperDOMPrevBtn.removeEventListener("click", triggerPrevSegment);
      upperDOMNextBtn.removeEventListener("click", triggerNextSegment);
    });

    const onCompareClick = (e) => {
      if (node._vseqViewerUiDisposed || lowerDOMCompareBtn.disabled) return;
      e.stopPropagation();
      node.onCycleCompareMode?.();
    };
    const onFlagClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      node.onCycleFlag?.(currentState.currentIndex);
    };
    const onFollowClick = (e) => {
      if (node._vseqViewerUiDisposed) return;
      e.stopPropagation();
      node.onToggleFollowLock?.();
    };

    lowerDOMCompareBtn.addEventListener("click", onCompareClick);
    lowerDOMFlagBtn.addEventListener("click", onFlagClick);
    lowerDOMFollowBtn.addEventListener("click", onFollowClick);
    cleanupFns.push(() => {
      lowerDOMCompareBtn.removeEventListener("click", onCompareClick);
      lowerDOMFlagBtn.removeEventListener("click", onFlagClick);
      lowerDOMFollowBtn.removeEventListener("click", onFollowClick);
    });

    // --- Image Loading & Fallback Handling ---

    const syncFallbackMessage = () => {
      const images = currentState.images || [];
      const idx = currentState.currentIndex || 0;
      const item = images[idx];
      if (!item) return;
      // Only a settled failure shows the message, never a frame that is
      // still decoding into the back buffer.
      const baseHidden = !basePair.src && basePair.failed;
      const wipeHidden =
        upperDOMWipeOverlay.style.display === "none" || (!wipePair.src && wipePair.failed);
      if (baseHidden && wipeHidden) {
        const current = images[idx];
        upperDOMEmptyLabel.textContent = current?.cacheError
          ? current.cacheError
          : current?.evicted
            ? "Cache evicted — rerun to restore"
            : "Preview unavailable — source or cache file could not be read";
        upperDOMEmptyLabel.style.display = "block";
      }
    };

    const bindHighResFallback = (pair, imgEl, getItemFn, side = "A") => {
      const onLoad = () => {
        if (node._vseqViewerUiDisposed) return;
        // A back buffer that loaded via the fallback chain rises after
        // decode+paint, exactly like the fast path.
        if (imgEl !== frontImg(pair) && imgEl.dataset.vseqPendingFlip) {
          delete imgEl.dataset.vseqPendingFlip;
          const token = pair.token;
          const ready = typeof imgEl.decode === "function"
            ? imgEl.decode().catch(() => {})
            : Promise.resolve();
          ready.then(() => scheduleFlip(pair, token));
        }
        // Playback: no other DOM writes from load events; spec/info and
        // dimensions refresh once on pause/stop.
        if (playTimer) return;
        if (imgEl === frontImg(pair)) imgEl.style.visibility = "visible";
        upperDOMEmptyLabel.style.display = "none";
        const idx = currentState.currentIndex;
        const item = getItemFn();
        const prevW = side === "B" ? Number(item?.compareWidth || 0) : Number(item?.width || 0);
        const prevH = side === "B" ? Number(item?.compareHeight || 0) : Number(item?.height || 0);
        if (
          imgEl.naturalWidth > 0 &&
          imgEl.naturalHeight > 0 &&
          (imgEl.naturalWidth !== prevW || imgEl.naturalHeight !== prevH)
        ) {
          node.onImageDimensionsLoaded?.(idx, imgEl.naturalWidth, imgEl.naturalHeight, side);
        }
        renderSpecLabels();
        renderInfoBox();
      };
      const onError = () => {
        if (node._vseqViewerUiDisposed) return;
        const item = getItemFn();
        if (!item) return;
        const step = Number(imgEl.dataset.vseqFallbackStep || "0");
        if (step === 0) {
          const highFallback =
            side === "B" ? item.compareFallbackUrl || "" : item.fallbackUrl || "";
          if (highFallback && imgEl.src !== highFallback) {
            imgEl.dataset.vseqFallbackStep = "1";
            if (imgEl !== frontImg(pair)) pair.pendingSrc = highFallback;
            imgEl.src = highFallback;
            return;
          }
        }
        if (step <= 1) {
          const thumbFallback =
            side === "B" ? item.compareThumbUrl || "" : item.thumbUrl || "";
          if (thumbFallback && imgEl.src !== thumbFallback) {
            imgEl.dataset.vseqFallbackStep = "2";
            if (imgEl !== frontImg(pair)) pair.pendingSrc = thumbFallback;
            imgEl.src = thumbFallback;
            return;
          }
        }
        imgEl.style.visibility = "hidden";
        delete imgEl.dataset.vseqPendingFlip;
        if (imgEl === frontImg(pair)) pair.src = "";
        pair.failed = true;
        node.onImageLoadFailed?.(currentState.currentIndex, side);
        syncFallbackMessage();
      };
      imgEl.addEventListener("load", onLoad);
      imgEl.addEventListener("error", onError);
      cleanupFns.push(() => {
        imgEl.removeEventListener("load", onLoad);
        imgEl.removeEventListener("error", onError);
      });
    };

    for (const imgEl of basePair.els) {
      bindHighResFallback(
        basePair, imgEl,
        () => currentState.images?.[currentState.currentIndex] || null, "A",
      );
    }
    for (const imgEl of wipePair.els) {
      bindHighResFallback(
        wipePair, imgEl,
        () => currentState.images?.[currentState.currentIndex] || null, "B",
      );
    }

    node._vseqViewerUiCleanup = () => {
      node._vseqViewerUiDisposed = true;
      node._vseqCancelViewerRaf?.();
      while (cleanupFns.length > 0) {
        const fn = cleanupFns.pop();
        try {
          fn();
        } catch (_) {}
      }
    };

    // --- Filmstrip (Thumbnail-Only), Stage Spec Labels & Filename Info Bar Rendering ---

    const getThumbnailOnlySrc = (img) => thumbCandidates(img)[0] || "";

    const syncThumbBadge = (cardObj, flag) => {
      const fMeta = FLAG_META[flag] || FLAG_META.none;
      if (fMeta.badge) {
        if (!cardObj.badgeEl) {
          const badgeEl = document.createElement("span");
          badgeEl.className = "vseq-v-thumb-flag";
          cardObj.btn.appendChild(badgeEl);
          cardObj.badgeEl = badgeEl;
        }
        cardObj.badgeEl.textContent = fMeta.badge;
        cardObj.badgeEl.style.background = fMeta.badgeColor || "rgba(0,0,0,0.75)";
      } else if (cardObj.badgeEl) {
        cardObj.badgeEl.remove();
        cardObj.badgeEl = null;
      }
    };

    // One filmstrip card per video segment (one step), never per frame:
    // first frame as cover, play indicator, frame count and duration.
    const syncFilmstrip = (images, activeIdx) => {
      syncingFilmstrip = true;
      try {
      const segments = groupSegments(images);
      const activeSegment = segmentIndexForFrame(segments, activeIdx);
      if (playingSegmentKey &&
          !segments.some((seg) => `${seg.step}:${seg.startIndex}` === playingSegmentKey)) {
        stopPlay();
      }
      while (thumbCards.length > segments.length) {
        const removed = thumbCards.pop();
        removed?.cleanup?.();
        if (removed?.imgEl) removed.imgEl.removeAttribute("src");
        removed?.btn?.remove();
      }
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i];
        const img = segment.first || {};
        const key = `${segment.step}:${segment.startIndex}`;
        const candidates = thumbCandidates(img);
        const thumbSrc = candidates[0] || "";
        let cardObj = thumbCards[i];
        if (!cardObj || cardObj.key !== key) {
          cardObj?.cleanup?.();
          cardObj?.btn?.remove();
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "vseq-v-thumb";
          const tImg = document.createElement("img");
          tImg.loading = "lazy";
          tImg.decoding = "async";
          tImg.alt = img.sourceName || img.filename || `Segment ${segment.step}`;
          const placeholderEl = document.createElement("span");
          placeholderEl.className = "vseq-v-thumb-placeholder";
          placeholderEl.textContent = "Preview unavailable";
          const playEl = document.createElement("span");
          playEl.className = "vseq-v-thumb-play";
          playEl.textContent = "▶";
          const metaEl = document.createElement("span");
          metaEl.className = "vseq-v-thumb-meta";
          const metaLeft = document.createElement("span");
          const metaRight = document.createElement("span");
          metaEl.append(metaLeft, metaRight);
          btn.append(tImg, placeholderEl, playEl, metaEl);
          const segCopy = segment;
          const onThumbClick = (e) => {
            if (node._vseqViewerUiDisposed) return;
            e.stopPropagation();
            // Recompute at click time: frame counts may have grown since.
            const fresh = groupSegments(currentState.images || [])
              .find((seg) => seg.step === segCopy.step);
            if (fresh) playSegment(fresh);
          };
          btn.addEventListener("click", onThumbClick);
          cardObj = {
            key,
            btn,
            imgEl: tImg,
            placeholderEl,
            playEl,
            metaLeft,
            metaRight,
            candidates,
            currentSrc: "",
            // A transient thumb failure is remembered per source so later
            // syncs keep the fallback or placeholder instead of reviving
            // the broken image element.
            failedSrcs: new Set(),
            retriedSrcs: new Set(),
            retryTimer: null,
            badgeEl: null,
            lastFlag: null,
            cleanup: () => {
              btn.removeEventListener("click", onThumbClick);
              if (cardObj.retryTimer) clearTimeout(cardObj.retryTimer);
              cardObj.retryTimer = null;
            },
          };
          const showThumb = (src) => {
            cardObj.currentSrc = src;
            if (src) {
              if (tImg.getAttribute("src") !== src) tImg.src = src;
              tImg.style.display = "block";
              placeholderEl.style.display = "none";
            } else {
              tImg.style.display = "none";
              placeholderEl.style.display = "flex";
            }
          };
          cardObj.showThumb = showThumb;
          tImg.addEventListener("load", () => {
            // A cache-busted retry that loads heals the original source.
            for (const src of [...cardObj.failedSrcs]) {
              if (cardObj.currentSrc.startsWith(src)) cardObj.failedSrcs.delete(src);
            }
            showThumb(cardObj.currentSrc);
          });
          tImg.addEventListener("error", () => {
            const failed = cardObj.currentSrc;
            if (!failed) {
              showThumb("");
              return;
            }
            const original = cardObj.candidates.find((src) => failed.startsWith(src)) || failed;
            cardObj.failedSrcs.add(original);
            const fallback = resolveThumbSrc(cardObj.candidates, cardObj.failedSrcs);
            if (fallback) {
              showThumb(fallback);
              return;
            }
            showThumb("");
            // One delayed cache-busted retry of the original A thumb: the
            // failure window (owner check, cancelled request) is transient
            // and the cached file itself is usually fine.
            const primary = cardObj.candidates[0] || "";
            if (primary && !cardObj.retriedSrcs.has(primary) && !node._vseqViewerUiDisposed) {
              cardObj.retriedSrcs.add(primary);
              cardObj.retryTimer = setTimeout(() => {
                cardObj.retryTimer = null;
                if (node._vseqViewerUiDisposed || !cardObj.btn.isConnected) return;
                if (resolveThumbSrc(cardObj.candidates, cardObj.failedSrcs)) return;
                showThumb(cacheBustThumbSrc(primary, Date.now()));
              }, 1500);
            }
          });
          thumbCards[i] = cardObj;
          if (upperDOMFilmstrip.children[i]) {
            upperDOMFilmstrip.insertBefore(btn, upperDOMFilmstrip.children[i]);
          } else {
            upperDOMFilmstrip.appendChild(btn);
          }
        }
        cardObj.candidates = candidates;
        if (cardObj.placeholderEl) {
          cardObj.placeholderEl.textContent = img.cacheError
            ? "Cache failed"
            : img.evicted
              ? "Cache evicted"
              : "Preview unavailable";
        }
        // Respect recorded failures across syncs: never reset display back
        // to a failed source or hide the placeholder behind a broken img.
        const desiredSrc = resolveThumbSrc(candidates, cardObj.failedSrcs);
        const retryInFlight = cardObj.currentSrc &&
          candidates.some((src) => cardObj.currentSrc.startsWith(src) && cardObj.currentSrc !== src);
        if (desiredSrc) {
          if (cardObj.currentSrc !== desiredSrc) cardObj.showThumb(desiredSrc);
          else {
            cardObj.imgEl.style.display = "block";
            cardObj.placeholderEl.style.display = "none";
          }
        } else if (!retryInFlight) {
          cardObj.showThumb("");
        }
        // Segment flag: any flagged frame marks the whole segment card.
        const segFlag = images
          .slice(segment.startIndex, segment.endIndex + 1)
          .map((frame) => frame.flag || "none")
          .find((flag) => flag !== "none") || "none";
        if (cardObj.lastFlag !== segFlag) {
          cardObj.lastFlag = segFlag;
          syncThumbBadge(cardObj, segFlag);
        }
        const isPlaying = Boolean(playTimer) && playingSegmentKey === key;
        cardObj.btn.classList.toggle("active", i === activeSegment);
        cardObj.btn.classList.toggle("playing", isPlaying);
        cardObj.playEl.textContent = isPlaying ? "⏸" : "▶";
        cardObj.metaLeft.textContent = `#${segment.step}${img.audioUrl ? " ♪" : ""}`;
        const segFps = Number(img.frameRate) > 0 ? Number(img.frameRate) : playFps;
        cardObj.metaRight.textContent =
          `${segment.frameCount}f | ${formatSegmentDuration(segment.frameCount, segFps)}`;
        cardObj.btn.title =
          `Segment ${segment.step}: ` +
          `${img.sourceName || img.source_name || img.filename || img.fullPath || ""}` +
          ` | ${segment.frameCount} frames, ` +
          `${formatSegmentDuration(segment.frameCount, segFps)} at ${segFps} fps` +
          (img.audioUrl ? ", with audio" : "") +
          (isPlaying ? " | click to pause" : " | click to play") +
          (thumbSrc ? "" : img.evicted ? " (cache evicted, rerun to restore)" : " (preview unavailable)");
      }
      thumbCards[activeSegment]?.btn?.scrollIntoView?.({
        behavior: "auto",
        block: "nearest",
        inline: "nearest",
      });
      } finally {
        syncingFilmstrip = false;
      }
    };

    const isBareOrCorruptedName = (val) => {
      const s = String(val || "").trim();
      if (!s) return true;
      if (/^[0-9_]+_?$/i.test(s) && !/\.[a-z0-9]{2,5}$/i.test(s)) return true;
      if (/^[0-9a-zA-Z_-]{4,24}_[ab]_\d+x\d+_[0-9a-fA-F]{6,64}_*\.png$/i.test(s)) {
        return true;
      }
      return false;
    };

    const extractFromPathLike = (rawPath) => {
      let s = String(rawPath || "").trim();
      if (!s) return "";
      if (s.startsWith("/vseq/image") || s.startsWith("/vseq/thumb")) {
        try {
          const u = new URL(s, "http://localhost");
          s = u.searchParams.get("path") || s;
        } catch (_) {}
      } else if (s.startsWith("/view?")) {
        try {
          const u = new URL(s, "http://localhost");
          s = u.searchParams.get("filename") || s;
        } catch (_) {}
      }
      const base = (s.split("?")[0].replace(/\\/g, "/").split("/").pop() || "").trim();
      if (!base) return "";
      const compactLabeled = base.match(
        /^[0-9a-zA-Z_-]{4,24}_[ab]_\d+x\d+_[0-9a-fA-F]{6,64}_(.+?)(?:\.png)?$/i,
      );
      if (compactLabeled && compactLabeled[1]) {
        return String(compactLabeled[1]).replace(/_+$/g, "").trim();
      }
      return base.replace(/_+$/g, "").trim() || base;
    };

    const cleanPreviewLabel = (val, item = null) => {
      const s = String(val || "").trim();
      const match = s.match(/^Preview\((.+)\)$/i);
      const unwrapped = match && match[1] ? match[1].trim() : s;
      if (unwrapped && !isBareOrCorruptedName(unwrapped)) {
        const compactLabeled = unwrapped.match(
          /^[0-9a-zA-Z_-]{4,24}_[ab]_\d+x\d+_[0-9a-fA-F]{6,64}_(.+?)(?:\.png)?$/i,
        );
        if (compactLabeled && compactLabeled[1]) {
          return String(compactLabeled[1]).replace(/_+$/g, "").trim();
        }
        return unwrapped.replace(/_+$/g, "").trim() || unwrapped;
      }

      if (item) {
        const fromFull = extractFromPathLike(item.fullPath || item.url || item.thumbUrl || "");
        if (fromFull && !isBareOrCorruptedName(fromFull)) {
          return fromFull;
        }
      }
      return unwrapped.replace(/_+$/g, "").trim() || unwrapped;
    };

    const getNameA = (item) => {
      if (!item) return "";
      return cleanPreviewLabel(item.filename || "", item);
    };

    const renderSpecLabels = () => {
      if (node._vseqViewerUiDisposed) return;
      const images = currentState.images || [];
      const idx = currentState.currentIndex || 0;
      const item = images[idx];

      if (!item || currentState.isCleared) {
        upperDOMLeftSpecLabel.style.display = "none";
        upperDOMRightSpecLabel.style.display = "none";
        upperDOMLeftSpecLabel.textContent = "";
        upperDOMRightSpecLabel.textContent = "";
        return;
      }

      const hasA = Boolean(
        item.fullPath ||
          item.url ||
          item.fallbackUrl ||
          item.thumbUrl ||
          frontImg(basePair).getAttribute("src"),
      );
      const hasB = Boolean(
        item.comparePath ||
          item.compareUrl ||
          item.compareFallbackUrl ||
          item.compareThumbUrl ||
          frontImg(wipePair).getAttribute("src"),
      );

      const wA = hasA ? Number(item.width || frontImg(basePair).naturalWidth || 0) : 0;
      const hA = hasA ? Number(item.height || frontImg(basePair).naturalHeight || 0) : 0;
      const sizeA = hasA ? item.sizeBytes : null;
      const specA = formatImageSpec(wA, hA, sizeA);

      const wB = hasB ? Number(item.compareWidth || frontImg(wipePair).naturalWidth || 0) : 0;
      const hB = hasB ? Number(item.compareHeight || frontImg(wipePair).naturalHeight || 0) : 0;
      const sizeB = hasB ? (item.compareSizeBytes ?? null) : null;
      const specB = formatImageSpec(wB, hB, sizeB);

      const canCompare = hasBothABInputsConnected(node) || Boolean(item.compareUrl);
      const cMode = canCompare ? currentState.compareMode || "off" : "off";
      if (cMode === "wipe") {
        upperDOMLeftSpecLabel.textContent = formatStageSpecLabel("A", wA, hA, sizeA);
        upperDOMLeftSpecLabel.style.display = specA ? "block" : "none";
        upperDOMRightSpecLabel.textContent = formatStageSpecLabel("B", wB, hB, sizeB);
        upperDOMRightSpecLabel.style.display = specB ? "block" : "none";
      } else if (cMode === "toggle") {
        const showB = Boolean(currentState.toggleShowCompareB && specB);
        const spec = showB ? specB : specA;
        upperDOMLeftSpecLabel.textContent = showB
          ? formatStageSpecLabel("B", wB, hB, sizeB)
          : formatStageSpecLabel("A", wA, hA, sizeA);
        upperDOMLeftSpecLabel.style.display = spec ? "block" : "none";
        upperDOMRightSpecLabel.textContent = "";
        upperDOMRightSpecLabel.style.display = "none";
      } else {
        upperDOMLeftSpecLabel.textContent = formatStageSpecLabel("A", wA, hA, sizeA);
        upperDOMLeftSpecLabel.style.display = specA ? "block" : "none";
        upperDOMRightSpecLabel.textContent = "";
        upperDOMRightSpecLabel.style.display = "none";
      }
    };

    const renderInfoBox = () => {
      if (node._vseqViewerUiDisposed) return;
      const images = currentState.images || [];
      const idx = currentState.currentIndex || 0;
      const item = images[idx];

      const segments = groupSegments(images);
      const atSegment = segmentIndexForFrame(segments, idx);
      const arrows = segmentArrowState(
        currentState.isCleared ? 0 : segments.length, atSegment);
      upperDOMPrevBtn.disabled = arrows.prevDisabled;
      upperDOMNextBtn.disabled = arrows.nextDisabled;
      const hasSegment = images.length > 0 && !currentState.isCleared;
      upperDOMStage.classList.toggle("empty", !hasSegment);
      upperDOMPlayBtn.disabled = !hasSegment;
      upperDOMStagePrevBtn.disabled = !hasSegment || arrows.prevDisabled;
      upperDOMStageNextBtn.disabled = !hasSegment || arrows.nextDisabled;

      const canCompare = hasBothABInputsConnected(node) || Boolean(item?.compareUrl);
      const cMode = canCompare ? currentState.compareMode || "off" : "off";
      lowerDOMCompareBtn.disabled = !canCompare;
      lowerDOMCompareBtn.textContent = `A/B: ${cMode.charAt(0).toUpperCase() + cMode.slice(1)}`;
      lowerDOMCompareBtn.title = canCompare
        ? "A/B: Wipe = A left, B right | Toggle = A first, click for B"
        : "Connect video_a + video_b for A/B";
      lowerDOMCompareBtn.classList.toggle("active", canCompare && cMode !== "off");

      const currentFlag = item?.flag || "none";
      const fMeta = FLAG_META[currentFlag] || FLAG_META.none;
      lowerDOMFlagBtn.textContent = fMeta.label;
      lowerDOMFlagBtn.title = fMeta.title;
      lowerDOMFlagBtn.disabled = !item;
      lowerDOMFlagBtn.classList.toggle("active", currentFlag !== "none");

      const locked = !!currentState.userLocked;
      lowerDOMFollowBtn.textContent = locked ? "Locked" : "Follow";
      lowerDOMFollowBtn.classList.toggle("locked", locked);
      lowerDOMFollowBtn.classList.toggle("active", !locked);

      if (!item || currentState.isCleared) {
        lowerDOMInfoText.textContent = currentState.isCleared ? "Cleared" : "No segment";
        lowerDOMInfoText.title = currentState.isCleared ? "State cleared" : "";
        return;
      }

      const nameA = item.sourceName || item.source_name || getNameA(item);
      const step = Math.max(1, Math.floor(Number(item.step) || idx + 1));
      const sub = Math.max(0, Math.floor(Number(item.sub) || 0));
      const infoSegments = groupSegments(images);
      const segment = infoSegments[segmentIndexForFrame(infoSegments, idx)];
      const frameText = segment && segment.frameCount > 1
        ? ` | frame ${sub + 1}/${segment.frameCount}`
        : "";
      const completed = Math.max(0, Math.floor(Number(currentState.completed) || 0));
      const total = Math.max(0, Math.floor(Number(currentState.total) || 0));
      const countText = total > 0 ? ` [${completed}/${total}]` : "";
      lowerDOMInfoText.textContent =
        `#${step}${countText} ${nameA || "n/a"}${frameText}`;
      lowerDOMInfoText.title = item.fullPath || nameA || "";
    };

    // --- Stage Render & Public UI Update Hook ---

    // Flicker-free frame swap: a frame is fetched and decoded offscreen
    // first, then loaded into the back buffer UNDER the painted front
    // frame, decoded again as that element, and raised only after a
    // double-rAF paint. The visible layer's src never changes and the
    // previous frame stays painted until the new one is on top, so the
    // stage never blanks. A per-pair token drops stale swaps.
    // The probe element itself is retained in the cache: keeping only
    // the promise let the browser GC/evict the decoded bitmap, which
    // resurfaced as occasional fast flicker mid-playback.
    const decodedFrames = new Map();
    const DECODE_CACHE_MAX = 128;
    const decodeFrame = (src) => {
      const hit = decodedFrames.get(src);
      if (hit) {
        // LRU touch: frames near the playhead survive eviction.
        decodedFrames.delete(src);
        decodedFrames.set(src, hit);
        return hit.promise;
      }
      const probe = new Image();
      probe.decoding = "async";
      probe.src = src;
      const promise = (typeof probe.decode === "function"
        ? probe.decode()
        : new Promise((resolve, reject) => {
            probe.onload = resolve;
            probe.onerror = reject;
          })
      ).then(() => true, () => false);
      decodedFrames.set(src, { probe, promise });
      while (decodedFrames.size > DECODE_CACHE_MAX) {
        decodedFrames.delete(decodedFrames.keys().next().value);
      }
      return promise;
    };

    // Warm the decode cache ahead of the playhead so swaps are instant.
    // 24 frames of headroom; already-cached frames cost nothing, so the
    // per-frame call only fetches the newly entering frame.
    const PRELOAD_AHEAD = 24;
    const preloadAhead = (images, fromIdx, includeB) => {
      const end = Math.min(images.length - 1, fromIdx + PRELOAD_AHEAD);
      for (let i = fromIdx; i <= end; i += 1) {
        const item = images[i];
        if (!item) continue;
        const urlA = item.loadFailed
          ? ""
          : item.url || item.fallbackUrl || item.thumbUrl || "";
        if (urlA) decodeFrame(urlA);
        if (includeB && !item.compareLoadFailed) {
          const urlB =
            item.compareUrl || item.compareFallbackUrl || item.compareThumbUrl || "";
          if (urlB) decodeFrame(urlB);
        }
      }
    };

    const setPairSrc = (pair, nextSrc) => {
      const token = pair.token + 1;
      pair.token = token;
      if (!nextSrc) {
        if (!pair.src && !pair.pendingSrc &&
            pair.els.every((imgEl) => !imgEl.getAttribute("src"))) return;
        pair.src = "";
        pair.pendingSrc = "";
        pair.failed = false;
        for (const imgEl of pair.els) {
          imgEl.removeAttribute("src");
          imgEl.style.visibility = "hidden";
          delete imgEl.dataset.vseqFallbackStep;
          delete imgEl.dataset.vseqPendingFlip;
        }
        return;
      }
      if (pair.src === nextSrc && frontImg(pair).getAttribute("src")) {
        frontImg(pair).style.visibility = "visible";
        return;
      }
      pair.failed = false;
      pair.pendingSrc = nextSrc;
      const back = backImg(pair);
      delete back.dataset.vseqFallbackStep;
      delete back.dataset.vseqPendingFlip;
      decodeFrame(nextSrc).then((decoded) => {
        if (node._vseqViewerUiDisposed || pair.token !== token) return;
        // Load under the front frame: visible (so it rasterizes) but
        // covered by the opaque front layer until the flip.
        back.style.zIndex = "1";
        back.style.visibility = "visible";
        if (back.getAttribute("src") !== nextSrc) back.src = nextSrc;
        if (decoded) {
          const ready = typeof back.decode === "function"
            ? back.decode().catch(() => {})
            : Promise.resolve();
          ready.then(() => scheduleFlip(pair, token));
        } else {
          // Load failed offscreen: let the fallback chain run on the
          // back buffer; its load event flips, the front stays up.
          back.dataset.vseqPendingFlip = "1";
        }
      });
    };

    const renderAll = () => {
      rafId = null;
      if (node._vseqViewerUiDisposed) return;

      const images = currentState.images || [];
      const hasImages = images.length > 0;
      const safeIdx = hasImages
        ? Math.max(0, Math.min(currentState.currentIndex || 0, images.length - 1))
        : 0;
      currentState.currentIndex = safeIdx;

      if (!hasImages || currentState.isCleared) {
        currentState.hasUnseenNewFrame = false;
        currentState.toggleShowCompareB = false;
      }

      const showStage = hasImages && !currentState.isCleared;
      if (!showStage) {
        setText(upperDOMEmptyLabel, currentState.emptyText ||
          (currentState.isCleared ? "Viewer cleared" : "Waiting for video segments..."));
      }
      if (upperDOMStage.classList.contains("empty") === showStage) {
        upperDOMStage.classList.toggle("empty", !showStage);
      }
      if (upperDOMPlayBtn.disabled === showStage) {
        upperDOMPlayBtn.disabled = !showStage;
      }
      if (!showStage) {
        upperDOMStagePrevBtn.disabled = true;
        upperDOMStageNextBtn.disabled = true;
        setDisplay(soundOverlay, "none");
      }
      setDisplay(upperDOMEmptyLabel, showStage ? "none" : "block");
      setDisplay(upperDOMStageInner, showStage ? "flex" : "none");
      setDisplay(upperDOMStageBox, showStage ? "block" : "none");

      if (showStage) {
        const item = images[safeIdx];
        const canCompare = hasBothABInputsConnected(node) || Boolean(item.compareUrl);
        const cMode = canCompare ? currentState.compareMode || "off" : "off";

        const urlA = item.loadFailed
          ? ""
          : item.url || item.fallbackUrl || item.thumbUrl || "";
        const urlB = item.compareLoadFailed
          ? ""
          : item.compareUrl || item.compareFallbackUrl || item.compareThumbUrl || "";

        if (cMode === "toggle") {
          const showB = Boolean(currentState.toggleShowCompareB && urlB);
          setPairSrc(basePair, showB ? urlB : urlA);
          setPairSrc(wipePair, "");
          setDisplay(upperDOMWipeOverlay, "none");
          setDisplay(upperDOMWipeDivider, "none");
        } else if (cMode === "wipe" && urlB) {
          setPairSrc(basePair, urlA);
          setPairSrc(wipePair, urlB);
          setDisplay(upperDOMWipeOverlay, urlB ? "block" : "none");
          setDisplay(upperDOMWipeDivider, urlB ? "block" : "none");
          updateSplitVisual(currentState.splitRatio ?? 0.5);
        } else {
          setPairSrc(basePair, urlA || urlB);
          setPairSrc(wipePair, "");
          setDisplay(upperDOMWipeOverlay, "none");
          setDisplay(upperDOMWipeDivider, "none");
        }
        if (!urlA && !urlB) {
          setText(upperDOMEmptyLabel, item.cacheError
            ? item.cacheError
            : item.evicted
              ? "Cache evicted — rerun to restore"
              : "Preview unavailable — source or cache file could not be read");
          setDisplay(upperDOMEmptyLabel, "block");
        }
        syncFallbackMessage();
        applyTransformVisual();
      } else {
        setPairSrc(basePair, "");
        setPairSrc(wipePair, "");
        upperDOMWipeOverlay.style.display = "none";
        upperDOMWipeDivider.style.display = "none";
        resetViewTransform();
      }

      if (!playTimer) {
        setDisplay(upperDOMNewFrameBtn,
          hasImages && currentState.userLocked && currentState.hasUnseenNewFrame
            ? "inline-block"
            : "none");
        syncZoomPillVisual();
      }

      if (playTimer && hasImages) {
        // Playback fast path: only the stage swap above plus the frame
        // counter. Rebuilding the filmstrip (incl. scrollIntoView),
        // spec labels and the full info box every frame causes layout
        // churn and visible flicker; they refresh on pause/stop and
        // whenever the segment changes.
        const item = images[safeIdx];
        const segKey = `${item?.step ?? ""}:${images.length}`;
        const segChanged = segKey !== renderAll._lastPlaySegKey;
        preloadAhead(images, safeIdx + 1, Boolean(item?.compareUrl));
        if (segChanged) {
          renderAll._lastPlaySegKey = segKey;
          const segments = groupSegments(images);
          const atSegment = segmentIndexForFrame(segments, safeIdx);
          renderAll._playFrameCount = segments[atSegment]?.frameCount || 0;
          // The fast path skips renderInfoBox, so sync the arrows on
          // segment change: segment position decides (first/only hides
          // left, last hides right), not the frame inside the segment.
          const arrows = segmentArrowState(segments.length, atSegment);
          upperDOMStagePrevBtn.disabled = arrows.prevDisabled;
          upperDOMStageNextBtn.disabled = arrows.nextDisabled;
          upperDOMPrevBtn.disabled = arrows.prevDisabled;
          upperDOMNextBtn.disabled = arrows.nextDisabled;
          syncFilmstrip(images, safeIdx);
          renderSpecLabels();
        }
        const sub = Math.max(0, Math.floor(Number(item?.sub) || 0));
        const step = Math.max(1, Math.floor(Number(item?.step) || safeIdx + 1));
        const nameA = item?.sourceName || item?.source_name || getNameA(item);
        const frameTotal = renderAll._playFrameCount || 0;
        const completed = Math.max(0, Math.floor(Number(currentState.completed) || 0));
        const total = Math.max(0, Math.floor(Number(currentState.total) || 0));
        const countText = total > 0 ? ` [${completed}/${total}]` : "";
        // Frame counter + sound time are the only per-frame text writes,
        // throttled to ~10 Hz (segment change always writes); the exact
        // resting frame is written by renderInfoBox on pause/stop.
        const nowMs = performance.now();
        if (segChanged || nowMs - (renderAll._lastCounterAt || 0) >= 100) {
          renderAll._lastCounterAt = nowMs;
          syncSoundOverlay(safeIdx);
          setText(lowerDOMInfoText,
            `#${step}${countText} ${nameA || "n/a"}` +
            (frameTotal > 1 ? ` | frame ${sub + 1}/${frameTotal}` : ""));
        }
        return;
      }
      renderAll._lastPlaySegKey = "";
      syncFilmstrip(images, safeIdx);
      renderSpecLabels();
      renderInfoBox();
      syncSoundOverlay(safeIdx);
    };

    node.updateUI = (nextState = {}) => {
      if (node._vseqViewerUiDisposed) return;
      const nextRatio =
        nextState.splitRatio !== undefined
          ? Math.max(0, Math.min(1, Number(nextState.splitRatio) || 0.5))
          : currentState.splitRatio;
      const nextZoom =
        nextState.zoom !== undefined ? clampZoom(nextState.zoom) : currentState.zoom;
      const nextPanX =
        nextState.panX !== undefined
          ? Number(nextState.panX) || 0
          : nextZoom <= 1.0001
            ? 0
            : currentState.panX;
      const nextPanY =
        nextState.panY !== undefined
          ? Number(nextState.panY) || 0
          : nextZoom <= 1.0001
            ? 0
            : currentState.panY;

      currentState = {
        ...currentState,
        ...nextState,
        splitRatio: nextRatio,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
      };
      if (rafId == null) {
        const schedule =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame
            : (fn) => setTimeout(fn, 16);
        rafId = schedule(renderAll);
      }
    };

    renderAll();
    return ret;
  };
}