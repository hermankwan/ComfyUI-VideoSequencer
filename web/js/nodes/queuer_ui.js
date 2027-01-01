// © 2027 Herman Kwan | Released under the MIT License
// web/js/nodes/queuer_ui.js
// Pure view layer for VideoSeqQueuer: progress, checkpoint controls, and status readout.
// @layer view
// @version v0.1.0.20261230.2 | @date 2026-12-30 | Warning box anchored to the lower container bottom

import { MODE } from "../core/hub.js";
import {
  createNodeUIDOMBox,
  INITIAL_NODE_WIDTH,
  QUEUER_INITIAL_HEIGHT,
} from "../core/dombox.js";
import { formatQueuerSlotSummary } from "./queuer_total.js";

const STYLE_ID = "vseq-queuer-style";
const INITIAL_NODE_W = INITIAL_NODE_WIDTH;
const INITIAL_NODE_H = QUEUER_INITIAL_HEIGHT;
const MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

// --- Styles ---

function ensureQueuerStyles() {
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
    .vseq-q-progress-row {
      display: flex;
      flex: 0 0 auto;
      align-items: stretch;
      gap: 6px;
    }
    .vseq-q-progress {
      position: relative;
      flex: 1 1 auto;
      min-width: 0;
      height: 36px;
      background: #1d1d1d;
      border: 1px solid #3c424a;
      overflow: visible;
      box-sizing: border-box;
    }
    .vseq-q-progress.has-checkpoint {
      border-color: #29b6f6;
    }
    .vseq-q-progress.ckpt-mismatch {
      border-color: #ff4d5e;
    }
    .vseq-q-progress-fill {
      position: absolute;
      top: 0;
      left: 0;
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #1d5e49 0%, #287a5e 100%);
      pointer-events: none;
    }
    .vseq-q-progress-marker {
      display: none;
      position: absolute;
      top: -6px;
      left: 0%;
      width: 0;
      height: 0;
      transform: translateX(-50%);
      border-left: 5px solid transparent;
      border-right: 5px solid transparent;
      border-top: 7px solid #ff3b5c;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.75));
      z-index: 3;
      pointer-events: none;
    }
    .vseq-q-progress-marker.visible {
      display: block;
    }
    .vseq-q-progress-text {
      position: relative;
      z-index: 2;
      height: 100%;
      display: flex;
      align-items: center;
      padding: 0 10px;
      font-size: 12px;
      font-family: ${MONO_FONT};
      color: #d4dde4;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      pointer-events: none;
    }
    .vseq-q-ckpt-btn {
      flex: 0 0 36px;
      width: 36px;
      height: 36px;
      padding: 0;
      margin: 0;
      display: grid;
      place-items: center;
      background: #2b3138;
      border: 1px solid #49525e;
      border-radius: 4px;
      color: #d4dde4;
      font-family: ${MONO_FONT};
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      box-sizing: border-box;
    }
    .vseq-q-ckpt-btn:hover:not(:disabled) {
      background: #38414b;
    }
    .vseq-q-ckpt-btn:disabled {
      opacity: 0.35;
      cursor: not-allowed;
    }
    .vseq-q-ckpt-btn.has-ckpt {
      border-color: #ff3b82;
      background: #3d212c;
      color: #ffd6e6;
    }
    .vseq-q-ckpt-btn.saved {
      border-color: #4caf50;
      background: #223d28;
      color: #a5f3b4;
    }
    .vseq-q-ckpt-btn.mismatch {
      border-color: #f5b921;
      background: #3d3114;
      color: #ffd95a;
    }
    .vseq-q-row {
      display: flex;
      flex: 0 0 auto;
      gap: 5px;
    }
    .vseq-q-btn {
      flex: 1 1 0;
      min-width: 0;
      padding: 4px 6px;
      background: #333;
      border: 1px solid #555;
      color: #ccc;
      border-radius: 4px;
      cursor: pointer;
      font-family: inherit;
      font-size: 11px;
      font-weight: normal;
      line-height: 1.2;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .vseq-q-btn.queue-main {
      flex: 1.85 1 0;
      font-weight: 600;
    }
    .vseq-q-btn:hover:not(:disabled) {
      background: #444;
    }
    .vseq-q-btn:disabled {
      opacity: 0.35;
      cursor: not-allowed;
    }
    .vseq-q-btn.primary {
      border-color: #4a90d9;
      color: #9cc7f0;
      background: #283848;
    }
    .vseq-q-btn.stop-active {
      border-color: #d97757;
      color: #ffcab8;
      background: #472b25;
    }
    .vseq-q-btn.hold-active {
      border-color: #d4a738;
      color: #ffe38f;
      background: #3c321a;
      font-family: inherit;
      font-weight: normal;
    }
    .vseq-q-lower-wrap {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: 4px;
      width: 100%;
      min-width: 0;
      min-height: 0;
    }
    .vseq-q-info-text {
      width: 100%;
      font-family: ${MONO_FONT};
      font-size: 10.5px;
      line-height: 1.4;
      color: #949495;
      white-space: pre-line;
      overflow-wrap: anywhere;
    }
    .vseq-q-warning-box {
      display: none;
      /* Anchor to the bottom edge like the Loader warn zone; the summary stays on top. */
      margin-top: auto;
      align-items: flex-start;
      gap: 6px;
      width: 100%;
      padding: 4px 7px;
      background: rgba(245, 190, 24, 0.08);
      border-left: 2px solid #e0b238;
      color: #e55365;
      font-family: ${MONO_FONT};
      font-size: 10.5px;
      line-height: 1.32;
      overflow-wrap: anywhere;
      box-sizing: border-box;
    }
    .vseq-q-warning-box.hint {
      color: #d8b45a;
    }
    .vseq-q-warning-box.hint .vseq-q-warning-icon {
      color: #d8b45a;
    }
    .vseq-q-warning-icon {
      flex: 0 0 auto;
      font-size: 10.5px;
      line-height: 1.32;
      color: #f5b921;
      transform: translateY(0.5px);
    }
    .vseq-q-warning-text {
      flex: 1 1 auto;
      min-width: 0;
    }
  `;
}

// --- View Setup & Renderer ---

export function setupQueuerUI(nodeType) {
  const origNodeCreated = nodeType.prototype.onNodeCreated;

  nodeType.prototype.onNodeCreated = function () {
    const ret = origNodeCreated ? origNodeCreated.apply(this, arguments) : undefined;
    const node = this;
    if (node._vseqQueuerUiInitialized) return ret;
    node._vseqQueuerUiInitialized = true;

    ensureQueuerStyles();

    const { upperDOM, lowerDOM } = createNodeUIDOMBox(node, {
      widgetName: "vseq_queuer_dombox",
      initialWidth: INITIAL_NODE_W,
      initialHeight: INITIAL_NODE_H,
      initialHeightVue: INITIAL_NODE_H,
      initialHeightLegacy: INITIAL_NODE_H,
      upperDOM: { visible: true, flex: false },
      lowerDOM: { visible: true, flex: true },
      // Status and buttons stay visible while slot info scrolls below this floor.
      minHeight: 160,
    });

    lowerDOM.style.flexDirection = "column";
    lowerDOM.style.alignItems = "stretch";
    lowerDOM.style.justifyContent = "flex-start";

    const progressRow = document.createElement("div");
    progressRow.className = "vseq-q-progress-row";

    const progressWrap = document.createElement("div");
    progressWrap.className = "vseq-q-progress";

    const progressFill = document.createElement("div");
    progressFill.className = "vseq-q-progress-fill";

    const progressMarker = document.createElement("div");
    progressMarker.className = "vseq-q-progress-marker";

    const progressText = document.createElement("div");
    progressText.className = "vseq-q-progress-text";
    progressWrap.append(progressFill, progressMarker, progressText);

    const btnCkpt = document.createElement("button");
    btnCkpt.type = "button";
    btnCkpt.className = "vseq-q-ckpt-btn";

    progressRow.append(progressWrap, btnCkpt);

    const makeBtn = (className, text = "") => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = className;
      if (text) btn.textContent = text;
      return btn;
    };

    const rowPrimary = document.createElement("div");
    rowPrimary.className = "vseq-q-row";
    const btnQueue = makeBtn("vseq-q-btn queue-main primary");
    const btnPrev = makeBtn("vseq-q-btn", "‹ Prev");
    const btnNext = makeBtn("vseq-q-btn", "Next ›");
    rowPrimary.append(btnQueue, btnPrev, btnNext);

    const rowSecondary = document.createElement("div");
    rowSecondary.className = "vseq-q-row";
    const btnHold = makeBtn("vseq-q-btn", "Hold");
    btnHold.title = "Hold: lock frame | Prev/Next move it";
    const btnRescan = makeBtn("vseq-q-btn", "Rescan");
    const btnReset = makeBtn("vseq-q-btn", "Reset");
    rowSecondary.append(btnHold, btnRescan, btnReset);

    upperDOM.append(progressRow, rowPrimary, rowSecondary);

    const lowerWrap = document.createElement("div");
    lowerWrap.className = "vseq-q-lower-wrap";

    const summaryEl = document.createElement("div");
    summaryEl.className = "vseq-q-info-text";

    const warningBox = document.createElement("div");
    warningBox.className = "vseq-q-warning-box";

    const warningIcon = document.createElement("span");
    warningIcon.className = "vseq-q-warning-icon";
    warningIcon.textContent = "⚠";

    const warningText = document.createElement("span");
    warningText.className = "vseq-q-warning-text";

    warningBox.append(warningIcon, warningText);
    lowerWrap.append(summaryEl, warningBox);
    lowerDOM.appendChild(lowerWrap);

    let isRestoreMode = false;

    const bindClick = (el, fn) => {
      const handler = (e) => {
        e.stopPropagation();
        fn?.();
      };
      el.addEventListener("click", handler);
      return () => el.removeEventListener("click", handler);
    };

    const cleanups = [
      bindClick(btnCkpt, () =>
        isRestoreMode ? node.onRestoreCheckpointClicked?.() : node.onSaveCheckpointClicked?.(),
      ),
      bindClick(btnQueue, () => node.onQueueAllClicked?.()),
      bindClick(btnPrev, () => node.onPrevClicked?.()),
      bindClick(btnNext, () => node.onNextClicked?.()),
      bindClick(btnHold, () => node.onHoldClicked?.()),
      bindClick(btnRescan, () => node.onRescanClicked?.()),
      bindClick(btnReset, () => node.onResetClicked?.()),
    ];
    node._vseqQueuerUiCleanup = () => {
      for (const fn of cleanups) fn();
    };

    node.renderQueuerUI = function (vm = {}) {
      const pct = Math.max(0, Math.min(100, Number(vm.progressPct) || 0));
      progressFill.style.width = `${pct}%`;
      progressText.textContent = vm.progressLabel || "[ 0 / 0 ]";

      const hasCkpt = !!vm.hasCheckpoint;
      const isMismatch = !!vm.checkpointMismatch;
      isRestoreMode = Boolean(vm.ckptAction === "restore" && hasCkpt);

      const showMarker = Boolean(vm.showMarker) && !isMismatch && vm.markerPct != null;
      if (showMarker) {
        const markerClamped = Math.max(0, Math.min(100, Number(vm.markerPct) || 0));
        progressMarker.style.left = `${markerClamped}%`;
        progressMarker.title = vm.markerStep ? `Snapshot @${vm.markerStep}` : "";
        progressMarker.classList.add("visible");
      } else {
        progressMarker.classList.remove("visible");
        progressMarker.title = "";
      }

      progressWrap.classList.toggle("has-checkpoint", hasCkpt && !isMismatch);
      progressWrap.classList.toggle("ckpt-mismatch", isMismatch);

      btnCkpt.textContent = vm.ckptIcon || (isRestoreMode ? "🚩" : "💾");
      btnCkpt.title = vm.ckptTitle || "Save checkpoint";
      btnCkpt.disabled = !!vm.ckptDisabled;
      btnCkpt.className = isMismatch
        ? "vseq-q-ckpt-btn mismatch"
        : vm.saveJustSaved
          ? "vseq-q-ckpt-btn saved"
          : hasCkpt
            ? "vseq-q-ckpt-btn has-ckpt"
            : "vseq-q-ckpt-btn";

      const mode = vm.mode || MODE.IDLE;
      btnQueue.textContent = vm.queueBtnLabel || "Queue all";
      btnQueue.disabled = !!vm.queueBtnDisabled;
      btnQueue.className =
        mode === MODE.AUTO_RUNNING || mode === MODE.STOPPING
          ? "vseq-q-btn queue-main stop-active"
          : !vm.queueBtnDisabled
            ? "vseq-q-btn queue-main primary"
            : "vseq-q-btn queue-main";

      btnPrev.disabled = !!vm.prevDisabled;
      btnNext.disabled = !!vm.nextDisabled;

      btnHold.textContent = vm.holdLabel || "Hold";
      btnHold.disabled = !!vm.holdDisabled;
      btnHold.classList.toggle("hold-active", Boolean(vm.holdActive));
      btnHold.title = vm.holdActive
        ? "Release Hold | Queue reruns frame, no advance"
        : "Hold: lock frame | Prev/Next move it";

      btnRescan.disabled = !!vm.rescanDisabled;
      btnReset.disabled = !!vm.resetDisabled;
      btnReset.textContent = vm.resetLabel || "Reset";

      summaryEl.textContent =
        vm.summaryText || `• ${formatQueuerSlotSummary()}\n• Index: 0`;

      const hintText = !isMismatch && !vm.slotWarning ? String(vm.checkpointHint || "") : "";
      const alertText = isMismatch
        ? String(vm.mismatchMessage || "")
        : String(vm.slotWarning || "") || hintText;
      warningBox.classList.toggle("hint", Boolean(hintText));
      warningIcon.textContent = hintText ? "ⓘ" : "⚠";
      warningBox.style.display = alertText ? "flex" : "none";
      warningText.textContent = alertText;
    };

    node.renderQueuerUI({
      mode: MODE.IDLE,
      progressPct: 0,
      markerStep: 0,
      markerPct: null,
      showMarker: false,
      progressLabel: "Restoring...",
      hasCheckpoint: false,
      ckptAction: "save",
      ckptIcon: "💾",
      ckptTitle: "Save checkpoint",
      ckptDisabled: true,
      saveJustSaved: false,
      checkpointMismatch: false,
      mismatchMessage: "",
      checkpointHint: "",
      slotWarning: "",
      queueBtnLabel: "Queue all",
      queueBtnDisabled: true,
      prevDisabled: true,
      nextDisabled: true,
      holdLabel: "Hold",
      holdActive: false,
      holdDisabled: true,
      rescanDisabled: true,
      resetDisabled: true,
      summaryText: `• ${formatQueuerSlotSummary()}\n• Index: 0`,
    });

    return ret;
  };
}
