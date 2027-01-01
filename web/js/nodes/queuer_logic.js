// © 2027 Herman Kwan | Released under the MIT License
// web/js/nodes/queuer_logic.js
// Engine and controller layer for VideoSeqQueuer: member dispatch and prompt-claimed driving.
// @layer engine+controller
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { comfyGetJson, listImages, listPrompts } from "../core/api.js";
import {
  HUB_EVENTS,
  HUB_RESTORE_MODES,
  HUB_SECTIONS,
  MODE,
  buildNodeStateKey,
  captureSavedWorkflowViewState,
  clearLoaderUploadScopeEndpoint,
  clearReloadTransientState,
  clearSavedWorkflowViewState,
  clearSnapshotSectionsState,
  clearViewerCacheEndpoint,
  deleteWorkflowSnapshotFile,
  dispatchToMembers,
  ensureDestructiveIdentitySettled,
  validateDestructiveGate,
  generateCompactUid,
  lookupPromptEntry,
  promptClaims,
  registerPromptClaim,
  unwrapEnvelope,
  ensureQueuerId,
  fetchFullSnapshotDocument,
  findActiveQueuerNode,
  getWorkflowRestoreMode,
  loadCheckpointSnapshot,
  notifyUploadCleanupFailure,
  markExplicitCheckpointResume,
  readReloadTransientState,
  readSnapshotSectionState,
  resolveWorkflowIdentity,
  restoreSavedWorkflowViewState,
  applyCheckpointMemberParams,
  attachMemberParamWatchers,
  saveCheckpointSnapshot,
  syncMemberParams,
  scheduleGraphIdentityReconcile,
  waitForSnapshotIdentity,
  writeReloadTransientState,
  writeSnapshotSectionState,
} from "../core/hub.js";
import { readNodeUid, readWorkflowUid } from "../core/identity.js";
import {
  migrateLegacyInterface,
  migrateQueuerWidgetValues,
} from "../core/interface_migration.js";
import {
  CHECKPOINT_SEQUENCE_NOT_FOUND,
  CheckpointConfirmMemory,
  CheckpointResumeArm,
  calibrateRescan,
  canSaveCheckpoint,
  checkpointDisplayNotice,
  checkpointLoaderEntry,
  decideResetSnapshotAction,
  gradedMatch,
  directoryInUploadScope,
  loaderEntryHasImagePayload,
  loaderPresence,
  loaderSectionHasSequence,
  normalizeLoaderSection,
  planCheckpointLoaderRestore,
  planResetUploadCleanup,
  queuerProgressIsNonEmpty,
  queuerRestorePlan,
  queuerRestoreWouldRegress,
  resumeStartIndex,
} from "../core/snapshot.js";
import {
  applyQueuerSlotLabels,
  classifyQueuerSlotSource,
  computeMembers,
  describeMembers,
  queuerSlotInputName,
  upstreamThroughReroutes,
} from "../core/membership.js";
import {
  extractPromptId,
  planRunSessionAdoption,
  promptContainsNode,
  promptIdFromEvent,
  promptNodeInput,
  promptWorkflowUid,
  queuerRunSessionKey,
  queuerRunSessions,
} from "../core/envelope.js";
import { setupQueuerUI } from "./queuer_ui.js";
import {
  computeModeTotal,
  formatQueuerSlotSummary,
  formatQueuerTotalText,
  lastFrameModeWarning,
  modeLongest,
  normalizeLastFrameMode,
  preserveUnresolvedSlotCounts,
} from "./queuer_total.js";

const STEP_DELAY_MS = 150;
const SAVE_FLASH_MS = 800;
const MAX_VIEWER_CKPT_IMAGES = 300;

const MSG_SEQ_MISMATCH =
  "Sequence mismatch detected. Click Rescan after reloading the matched one, or Reset to clear.";
const MSG_SINGLE_QUEUER_LIMIT =
  "Only one VideoSeq Queuer is allowed per workflow.";

function markGraphSwitching(graph, durationMs = 2500) {
  const g = graph || null;
  if (!g) return;
  g._vseqSwitchingWorkflow = true;
  if (g._vseqSwitchTimer) clearTimeout(g._vseqSwitchTimer);
  const startedAt = Date.now();
  const releaseWhenSettled = () => {
    // The guard follows restore settlement, not a fixed switch duration.
    const pending = (Array.isArray(g._nodes) ? g._nodes : []).some(
      (n) => n && !n._vseqDisposed && n._vseqRestoreSettled === false,
    );
    if (pending && Date.now() - startedAt < 60000) {
      g._vseqSwitchTimer = setTimeout(releaseWhenSettled, 500);
      return;
    }
    g._vseqSwitchingWorkflow = false;
    g._vseqSwitchTimer = null;
  };
  g._vseqSwitchTimer = setTimeout(releaseWhenSettled, durationMs);
}

function hookGraphClearForSwitchGuard(graph) {
  const g = graph || null;
  if (!g || typeof g.clear !== "function" || g._vseqClearHooked) return;
  g._vseqClearHooked = true;
  const origClear = g.clear;
  g.clear = function () {
    markGraphSwitching(this, 2500);
    return origClear.apply(this, arguments);
  };
}

function isQueuerNode(node) {
  if (!node) return false;
  const cls = String(node.type || node.comfyClass || "");
  return cls === "VideoSeqQueuer" || cls.includes("VideoSeqQueuer");
}

function findOtherQueuerInGraph(node, graph = null) {
  const g = graph || node?.graph || null;
  const nodes = Array.isArray(g?._nodes) ? g._nodes : [];
  return (
    nodes.find(
      (n) => n && n !== node && !n._vseqDisposed && !n._vseqRejectedDuplicate && isQueuerNode(n),
    ) || null
  );
}

function notifySingleQueuerBlocked() {
  if (app?.extensionManager?.toast?.add) {
    app.extensionManager.toast.add({
      severity: "warn",
      summary: "VideoSeq Queuer",
      detail: MSG_SINGLE_QUEUER_LIMIT,
      life: 3200,
    });
  } else if (typeof window !== "undefined") {
    console.warn(`[VideoSeqQueuer] ${MSG_SINGLE_QUEUER_LIMIT}`);
  }
}

function toBasenameKey(candidate) {
  if (!candidate) return "";
  const trimmed = String(candidate).trim();
  if (!trimmed) return "";
  if (trimmed === "__image_input__") return "__image_input__";
  const clean = trimmed.split("?")[0].replace(/\\/g, "/");
  const parts = clean.split("/").filter(Boolean);
  return (parts[parts.length - 1] || clean).toLowerCase();
}

function extractComparableFileKey(item) {
  if (!item) return "";
  if (typeof item === "string") return toBasenameKey(item);
  if (typeof item === "object") {
    return toBasenameKey(
      item.filename || item.name || item.path || item.fullPath || item.file || "",
    );
  }
  return "";
}

function buildSortedBasenameSignature(rawSigOrFiles) {
  const list = Array.isArray(rawSigOrFiles)
    ? rawSigOrFiles
    : String(rawSigOrFiles || "")
        .split("|")
        .filter(Boolean);
  return list
    .map((entry) => extractComparableFileKey(entry))
    .filter(Boolean)
    .sort()
    .join("|");
}

function isExternalBatchOnly(files = [], hasExternalBatchInput = false) {
  if (hasExternalBatchInput) return true;
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every((f) => extractComparableFileKey(f) === "__image_input__");
}

function getEventBus() {
  return app?.api || api || null;
}

function isNodeBusy(node) {
  return Boolean(
    node._vseqDisposed ||
      node._vseqRejectedDuplicate ||
      node._vseqPromptInFlight ||
      node._vseqMode === MODE.AUTO_RUNNING ||
      node._vseqMode === MODE.STOPPING,
  );
}

export class QueueSequenceLogic {
  clampIndex(index, total, { allowZero = false } = {}) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    if (safeTotal <= 0) return 0;
    const raw = Number.isFinite(Number(index)) ? Math.floor(Number(index)) : 0;
    if (allowZero && raw <= 0) return 0;
    if (raw <= 0) return 1;
    return Math.max(1, Math.min(raw, safeTotal));
  }

  toZeroBasedIndex(index, total) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    if (safeTotal <= 0) return 0;
    const raw = Number.isFinite(Number(index)) ? Math.floor(Number(index)) : 0;
    if (raw <= 0) return 0;
    return Math.max(0, Math.min(raw - 1, safeTotal - 1));
  }

  toOneBasedIndex(zeroBasedIndex, total) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    if (safeTotal <= 0) return 0;
    const rawZero = Number.isFinite(Number(zeroBasedIndex)) ? Math.floor(Number(zeroBasedIndex)) : 0;
    const clampedZero = Math.max(0, Math.min(rawZero, safeTotal - 1));
    return clampedZero + 1;
  }

  buildSequenceSignature(files = []) {
    if (!Array.isArray(files) || files.length === 0) return "";
    return files
      .map((item) => extractComparableFileKey(item))
      .filter(Boolean)
      .join("|");
  }

  buildMultiSlotSignature(slotCounts = [], slotFiles = []) {
    return [0, 1]
      .map((i) => {
        const cnt = Math.max(0, Number(slotCounts[i]) || 0);
        const sig = this.buildSequenceSignature(slotFiles[i] || []);
        return `S${i + 1}:${cnt}:${sig}`;
      })
      .join("||");
  }

  longestSlot(slotCounts = []) {
    return Math.max(
      0,
      ...(Array.isArray(slotCounts) ? slotCounts.map((n) => Math.max(0, Number(n) || 0)) : [0]),
    );
  }

  computeEffectiveMaxTotal(slotCounts = [], maxTotalLimit = 0,
    lastFrameMode = "none", promptCount = 0, refCount = 0) {
    return computeModeTotal({
      mode: lastFrameMode, slotCounts, promptCount, refCount, totalLimit: maxTotalLimit,
    });
  }

  mapStepIndexForSlot(stepIndex, slotLen) {
    const len = Math.max(0, Math.floor(Number(slotLen) || 0));
    if (len <= 0) return 0;
    return ((Math.max(1, Math.floor(Number(stepIndex) || 1)) - 1) % len) + 1;
  }

  slotIndicesForStep(stepIndex, slotCounts = [], lastFrameMode = "none") {
    const mode = normalizeLastFrameMode(lastFrameMode);
    const first = this.mapStepIndexForSlot(stepIndex, slotCounts?.[0] || 0);
    if (mode === "next") {
      return [first, this.mapStepIndexForSlot(stepIndex + 1, slotCounts?.[0] || 0)];
    }
    if (mode === "slot") {
      return [first, this.mapStepIndexForSlot(stepIndex, slotCounts?.[1] || 0)];
    }
    return [first, 0];
  }

  planAfterStepCompleted({ activeIndex, total }) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    const safeIdx = this.clampIndex(activeIndex, safeTotal, { allowZero: false });
    if (safeTotal <= 0) {
      return { action: "done", completedCount: 0, nextIndex: 0 };
    }
    const completedCount = Math.min(safeTotal, safeIdx);
    if (completedCount >= safeTotal) {
      return { action: "done", completedCount: safeTotal, nextIndex: safeIdx };
    }
    return {
      action: "advance",
      completedCount,
      nextIndex: Math.min(safeTotal, safeIdx + 1),
    };
  }

  validateCheckpointAgainstSequence(
    ckpt,
    {
      files = [],
      total = 0,
      slotCounts = [0, 0],
      slotFiles = [[], []],
      promptCount = 0,
      refCount = 0,
      lastFrameMode = "none",
      maxTotal = 0,
      loaderState = null,
      loaderSections = null,
      hasExternalBatchInput = false,
      allowAfterClearReload = false,
      confirmed = false,
    } = {},
  ) {
    if (!ckpt || typeof ckpt !== "object") {
      return { valid: false, level: "missing", needsConfirm: false, reason: MSG_SEQ_MISMATCH };
    }
    // Expected Loaders keyed by node UID on both sides. The prompt Loader
    // may hold no frame slot, so collect UIDs from every stored shape, not
    // only members.loaders.
    const loaderMap = ckpt.loader && typeof ckpt.loader === "object" &&
        !ckpt.loader.directory && !ckpt.loader.files &&
        !ckpt.loader.prompt_directory && !Array.isArray(ckpt.loader.loaders)
      ? ckpt.loader : {};
    const memberUids = [...new Set([
      ...(ckpt.members?.loaders || [])
        .map((member) => String(member?.node_uid || member?.nodeUid || member || "")),
      String(ckpt.members?.prompt_loader || ckpt.members?.promptLoader || ""),
      ...Object.keys(ckpt.loaders || {}),
      ...Object.keys(loaderMap),
      ...(Array.isArray(ckpt.loader?.loaders) ? ckpt.loader.loaders : [])
        .map((entry) => String(entry?.node_uid || entry?.nodeUid || "")),
      String(ckpt.loader?.node_uid || ckpt.loader?.nodeUid || ""),
    ].filter(Boolean))];
    let expectedLoaders = memberUids
      .map((uid) => checkpointLoaderEntry(ckpt, uid))
      .filter(Boolean);
    if (expectedLoaders.length === 0 &&
        (ckpt.loader?.directory || ckpt.loader?.files ||
         ckpt.loader?.prompt_directory || ckpt.loader?.prompt_items?.length)) {
      expectedLoaders = [ckpt.loader];
    }
    const currentSections = Array.isArray(loaderSections) && loaderSections.length > 0
      ? loaderSections
      : [{ ...(loaderState || {}), directory: loaderState?.directory || "", files }];
    const currentByUid = new Map(
      currentSections
        .filter((section) => section?.node_uid || section?.nodeUid)
        .map((section) => [String(section.node_uid || section.nodeUid), section]),
    );
    const currentFor = (expected, index) => {
      const expectedUid = String(expected?.node_uid || expected?.nodeUid || "");
      return currentByUid.get(expectedUid) ||
        (currentByUid.size === 0 ? currentSections[index] || currentSections[0] : null);
    };
    // A checkpoint saved with prompts never resumes after a permanent
    // prompt Clear, even when images alone still match the total; the
    // graded plan names it before the total check can misreport it as an
    // image count change. Pending prompts pass: the flag restores them,
    // exactly like a pending image sequence.
    {
      const promptPlan = planCheckpointLoaderRestore(
        ckpt,
        currentSections.map((section, i) => ({
          nodeUid: String(section?.node_uid || section?.nodeUid ||
            expectedLoaders[i]?.node_uid || expectedLoaders[i]?.nodeUid || ""),
          active: section?.pending ? null : section,
          pending: section?.pending ? section : null,
          prompt: section,
        })),
      );
      const promptBlocked = promptPlan.decisions.find(
        (decision) => decision.level === "prompt_cleared",
      );
      if (promptBlocked) {
        return {
          valid: false, level: "prompt_cleared",
          needsConfirm: false, reason: promptBlocked.reason,
        };
      }
    }
    const ckptTotal = Math.max(0, Math.floor(Number(ckpt.total) || 0));
    const effectiveTotal =
      total > 0
        ? Math.max(0, Math.floor(Number(total) || 0))
        : this.computeEffectiveMaxTotal(slotCounts, maxTotal, lastFrameMode, promptCount, refCount);
    if (ckptTotal <= 0 || effectiveTotal <= 0) {
      return { valid: false, level: "missing", needsConfirm: false, reason: MSG_SEQ_MISMATCH };
    }
    if (ckptTotal !== effectiveTotal) {
      return {
        valid: false,
        level: "count_mismatch",
        needsConfirm: false,
        reason: `Image count changed (${ckptTotal} -> ${effectiveTotal}); checkpoint cannot resume. Reset or reload the matching sequence.`,
      };
    }
    const resumeIdx = Math.floor(Number(ckpt.index) || 0);
    if (resumeIdx < 0 || resumeIdx > effectiveTotal) {
      return { valid: false, level: "missing", needsConfirm: false, reason: MSG_SEQ_MISMATCH };
    }
    if (isExternalBatchOnly(files, hasExternalBatchInput)) {
      return { valid: true, level: "exact", needsConfirm: false, reason: "" };
    }
    let worst = { level: "exact", ok: true, needsConfirm: false, reason: "" };
    for (let i = 0; i < expectedLoaders.length; i += 1) {
      // A prompt-only frozen entry has no image sequence to grade; its
      // total is the prompt count, already checked above and by the
      // prompt plan. Grading it as images read pending/reloaded prompts
      // as a missing sequence and kept the checkpoint red after Reload.
      if (!loaderEntryHasImagePayload(expectedLoaders[i])) continue;
      const current = currentFor(expectedLoaders[i], i);
      if (!current) {
        return {
          valid: false,
          level: "missing",
          needsConfirm: false,
          reason: CHECKPOINT_SEQUENCE_NOT_FOUND,
        };
      }
      const match = gradedMatch(expectedLoaders[i], current);
      if (!match.ok) {
        return {
          valid: false,
          ...match,
          reason: match.level === "missing" ? CHECKPOINT_SEQUENCE_NOT_FOUND : match.reason,
        };
      }
      if (match.needsConfirm) worst = match;
    }
    if (worst.needsConfirm && !confirmed) {
      return { valid: false, ...worst };
    }
    return { valid: true, level: worst.level, needsConfirm: false, reason: "" };
  }

  computeDisplayStep({
    index,
    completedCount,
    total,
    isFinished,
    mode = MODE.IDLE,
    hold = false,
    manualStepped = false,
    checkpointLoaded = false,
    promptInFlight = false,
  }) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    if (safeTotal <= 0) return 0;
    const safeIdx = this.clampIndex(index, safeTotal, { allowZero: true });
    const safeCompleted = Math.max(
      0,
      Math.min(safeTotal, Math.floor(Number(completedCount) || 0)),
    );
    if (isFinished && safeCompleted >= safeTotal) return safeTotal;
    // Cursor and completed are separate facts; idle progress is completed only.
    const cursorVisible =
      mode === MODE.AUTO_RUNNING ||
      mode === MODE.STOPPING ||
      promptInFlight ||
      hold ||
      manualStepped ||
      checkpointLoaded;
    return cursorVisible ? Math.max(safeCompleted, safeIdx) : safeCompleted;
  }

  computeProgressStep({
    mode,
    index,
    completedCount,
    total,
    isFinished,
    hold = false,
    manualStepped = false,
    checkpointLoaded = false,
    promptInFlight = false,
  }) {
    return this.computeDisplayStep({
      index,
      completedCount,
      total,
      isFinished,
      mode,
      hold,
      manualStepped,
      checkpointLoaded,
      promptInFlight,
    });
  }

  buildViewModel({
    mode,
    index,
    completedCount,
    total,
    slotCounts = [0, 0],
    slotKinds = [],
    promptCount = 0,
    refCount = 0,
    lastFrameMode = "none",
    slotWarning = "",
    maxTotalLimit = 0,
    maxTotalConnected = false,
    filename,
    checkpoint,
    checkpointLoaded,
    isFinished,
    mismatchMessage,
    checkpointHint = "",
    saveJustSaved,
    snapshotMarkerStep,
    hold = false,
    holdIndex = 0,
    promptInFlight = false,
    interrupted = false,
    manualStepped = false,
    blockedDuplicate = false,
    truncated = false,
    restoring = false,
    resetting = false,
  }) {
    if (blockedDuplicate) {
      return {
        mode: MODE.IDLE,
        hold: false,
        holdIndex: 0,
        progressPct: 0,
        markerStep: 0,
        markerPct: null,
        showMarker: false,
        progressLabel: "[ 0 / 0 ]",
        hasCheckpoint: false,
        ckptAction: "save",
        ckptIcon: "💾",
        ckptTitle: MSG_SINGLE_QUEUER_LIMIT,
        ckptDisabled: true,
        saveJustSaved: false,
        checkpointMismatch: true,
        mismatchMessage: MSG_SINGLE_QUEUER_LIMIT,
        checkpointHint: "",
        queueBtnLabel: "Queue all",
        queueBtnDisabled: true,
        prevDisabled: true,
        nextDisabled: true,
        holdLabel: "Hold",
        holdActive: false,
        holdDisabled: true,
        totalCapped: false,
        rescanDisabled: true,
        resetDisabled: true,
        resetLabel: "Reset",
        resetting: false,
        slotWarning: "",
        summaryText: `• ${formatQueuerSlotSummary()}\n• Index: 0 | ${formatQueuerTotalText()}`,
      };
    }

    const activeMode = mode || MODE.IDLE;
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    const safeIdx = this.clampIndex(index, safeTotal, { allowZero: true });
    const safeCompleted = Math.max(
      0,
      Math.min(safeTotal, Math.floor(Number(completedCount) || 0)),
    );
    const isHeld = Boolean(hold) && safeTotal > 0;
    const heldIndex = isHeld
      ? this.clampIndex(holdIndex || safeIdx || safeCompleted || 1, safeTotal, { allowZero: false })
      : 0;
    const isSequenceDone =
      safeTotal > 0 && (Boolean(isFinished) || safeCompleted >= safeTotal);

    const displayArgs = {
      mode: activeMode,
      index: isHeld ? heldIndex : safeIdx,
      completedCount: safeCompleted,
      total: safeTotal,
      isFinished: isSequenceDone,
      hold: isHeld,
      manualStepped: Boolean(manualStepped),
      checkpointLoaded: Boolean(checkpointLoaded),
      promptInFlight: Boolean(promptInFlight),
    };
    // A pending-clear hint keeps the checkpoint progress on screen; the live
    // total already dropped with the cleared slot and must not read [0/N].
    const hintTotal = checkpointHint && !mismatchMessage && checkpoint
      ? Math.max(0, Math.floor(Number(checkpoint.total) || 0)) : 0;
    const displayTotal = hintTotal > 0 ? hintTotal : safeTotal;
    const currentStep = mismatchMessage
      ? 0
      : hintTotal > 0
        ? Math.max(0, Math.min(hintTotal, Math.floor(Number(
            checkpoint.completed_count ?? checkpoint.completedCount ?? checkpoint.index) || 0)))
        : this.computeDisplayStep(displayArgs);

    const progressPct = displayTotal > 0 ? (currentStep / displayTotal) * 100 : 0;

    const hasSavedCheckpoint = Boolean(checkpoint && typeof checkpoint === "object");
    const resolvedMarkerStep =
      displayTotal > 0 && !mismatchMessage && hasSavedCheckpoint && Number(snapshotMarkerStep) > 0
        ? Math.max(1, Math.min(displayTotal, Math.floor(Number(snapshotMarkerStep))))
        : 0;
    const markerPct =
      displayTotal > 0 && resolvedMarkerStep > 0
        ? (resolvedMarkerStep / displayTotal) * 100
        : null;

    const longestForLabel = modeLongest({ mode: lastFrameMode, slotCounts, promptCount, refCount });
    const capForLabel = Math.max(0, Math.floor(Number(maxTotalLimit) || 0));
    const labelParts = resetting
      ? ["Resetting..."]
      : restoring
      ? ["Restoring..."]
      : [
      hintTotal <= 0 && (truncated === true ||
      (capForLabel > 0 && longestForLabel > capForLabel && safeTotal === capForLabel))
        ? `[ ${currentStep} / ${displayTotal} max ]`
        : `[ ${currentStep} / ${displayTotal} ]`,
        ];
    if (saveJustSaved && !restoring && !resetting) {
      labelParts.push("Saved");
    }
    if (filename && !mismatchMessage && !checkpointHint && safeTotal > 0 && currentStep > 0 && !restoring && !resetting) {
      labelParts.push(filename);
    }

    const isRunning = activeMode === MODE.AUTO_RUNNING;
    const isStopping = activeMode === MODE.STOPPING;
    const isBusy = isRunning || isStopping || isHeld || Boolean(promptInFlight);

    const canHold = !isRunning && !isStopping && !promptInFlight && safeTotal > 0;
    const holdLabel = isHeld ? `Hold @${heldIndex} | Release` : "Hold";
    const holdDisabled = isHeld ? Boolean(promptInFlight) : !canHold;

    const counts = [0, 1].map((i) =>
      Math.max(0, Math.floor(Number(slotCounts?.[i]) || 0)));
    const longest = modeLongest({ mode: lastFrameMode, slotCounts: counts, promptCount, refCount });
    const cap = Math.max(0, Math.floor(Number(maxTotalLimit) || 0));
    const totalCapped =
      truncated === true || (cap > 0 && longest > cap && safeTotal === cap);
    const summaryText = [
      `• ${formatQueuerSlotSummary({
        slotCounts: counts,
        slotKinds,
        promptCount,
        refCount,
      })}`,
      `• Index: ${safeIdx}${isHeld ? ` (held)` : ""} | ${formatQueuerTotalText({ total: safeTotal, connected: Boolean(maxTotalConnected) })}`,
    ].join("\n");

    const saveGate = canSaveCheckpoint({
      mode: activeMode,
      interrupted,
      finished: isSequenceDone,
      manualStepped,
      hasCheckpoint: hasSavedCheckpoint,
      promptInFlight,
      hold: isHeld,
      total: safeTotal,
      completed: safeCompleted,
    });
    const ckptTitle = isStopping
      ? "Waiting for current image processing to finish before saving checkpoint..."
      : hasSavedCheckpoint
        ? "Click 🚩 to load/resume saved checkpoint (repeatable; Reset to clear)"
        : saveGate.ok
          ? "Save checkpoint"
          : saveGate.reason;

    return {
      mode: activeMode,
      hold: isHeld,
      holdIndex: heldIndex,
      totalCapped,
      progressPct,
      markerStep: resolvedMarkerStep,
      markerPct,
      showMarker: markerPct !== null,
      progressLabel: labelParts.join("  "),
      hasCheckpoint: hasSavedCheckpoint,
      ckptAction: hasSavedCheckpoint ? "restore" : "save",
      ckptIcon: hasSavedCheckpoint ? "🚩" : "💾",
      ckptTitle,
      ckptDisabled: resetting || restoring
        ? true
        : hasSavedCheckpoint
          ? isRunning || isStopping || isHeld || Boolean(promptInFlight)
          : !saveGate.ok,
      saveJustSaved: Boolean(saveJustSaved),
      checkpointMismatch: Boolean(mismatchMessage),
      mismatchMessage: mismatchMessage || "",
      checkpointHint: mismatchMessage ? "" : checkpointHint || "",
      queueBtnLabel: isRunning ? "Stop" : isStopping ? "Stopping..." : "Queue all",
      // An unsupported wired slot warns and blocks Queue all while idle;
      // Stop stays available during a run.
      queueBtnDisabled: resetting || restoring || isStopping || isHeld ||
        (!isRunning && (safeTotal <= 0 || Boolean(slotWarning))),
      prevDisabled:
        resetting || restoring || isRunning || isStopping || Boolean(promptInFlight) || safeTotal <= 0 || safeIdx <= 1,
      nextDisabled:
        resetting || restoring ||
        isRunning ||
        isStopping ||
        Boolean(promptInFlight) ||
        safeTotal <= 0 ||
        safeIdx <= 0 ||
        safeIdx >= safeTotal,
      holdLabel,
      holdActive: isHeld,
      holdDisabled: resetting || restoring || holdDisabled,
      rescanDisabled: resetting || restoring || isBusy,
      resetDisabled: resetting || restoring || isStopping || Boolean(promptInFlight),
      resetLabel: resetting ? "Resetting..." : "Reset",
      resetting: Boolean(resetting),
      restoring: Boolean(restoring),
      slotWarning: String(slotWarning || ""),
      summaryText,
    };
  }
}

const queueLogic = new QueueSequenceLogic();

// Resolve one mixed slot's wired source through reroutes/passthrough and
// classify its payload kind from the connected output.
function getSlotSource(queuerNode, slotIndex) {
  const inputName = queuerSlotInputName(slotIndex + 1);
  const input = (queuerNode?.inputs || []).find((inp) => inp?.name === inputName);
  const connected = Boolean(
    input && (input.link != null ||
      (Array.isArray(input.links) && input.links.some((id) => id != null))),
  );
  const graph = queuerNode?.graph || null;
  const upstream = graph ? upstreamThroughReroutes(graph, queuerNode, inputName) : null;
  if (!upstream?.node) {
    return { origin: null, connected, kind: connected ? "unknown" : "empty", unsupportedType: "" };
  }
  const origin = upstream.node;
  const rawSlot = Array.isArray(upstream.link)
    ? upstream.link[2]
    : upstream.link?.origin_slot ?? upstream.link?.originSlot ?? upstream.link?.from_slot;
  const output = (origin.outputs || [])[Number(rawSlot)] || null;
  const ownLoader = isOwnSeqLoader(origin);
  const outputMethod = ownLoader
    ? (origin.widgets || []).find((w) => w?.name === "output_method")?.value || ""
    : "";
  const { kind, unsupportedType } = classifyQueuerSlotSource({
    ownLoader,
    outputName: output?.name || "",
    outputType: output?.type || "",
    outputMethod,
  });
  return { origin, connected: true, kind, unsupportedType };
}

// Live slot kinds and the unsupported warning, read straight from the
// wiring so connect/disconnect updates the readout without a resync. A
// connected slot whose source is still restoring keeps its last kind.
function readQueuerSlotKinds(node) {
  const previous = Array.isArray(node?._vseqSlotKinds) ? node._vseqSlotKinds : [];
  const kinds = [];
  const warnings = [];
  for (let i = 0; i < 2; i += 1) {
    const source = getSlotSource(node, i);
    const kind = source.kind === "unknown" && source.connected && previous[i]
      ? previous[i] : source.kind;
    kinds.push(kind);
    if (source.kind === "unsupported") {
      warnings.push(`${queuerSlotInputName(i + 1)}: unsupported input type (${source.unsupportedType}).`);
    }
  }
  return { kinds, warning: warnings.join(" ") };
}

// ref_video source: own Loader REF_VIDEO (or a third-party STRING path).
// A frame Loader wired here, or a ref Loader in the wrong output_method,
// warns and blocks Queue all; the backend raises the same on manual Queue.
function readQueuerRefWarning(node) {
  const graph = node?.graph || null;
  if (!graph || !inputConnected(node, "ref_video")) return "";
  const upstream = upstreamThroughReroutes(graph, node, "ref_video");
  if (!upstream?.node) return "";
  const origin = upstream.node;
  if (!isOwnSeqLoader(origin)) return "";
  const rawSlot = Array.isArray(upstream.link)
    ? upstream.link[2]
    : upstream.link?.origin_slot ?? upstream.link?.originSlot ?? upstream.link?.from_slot;
  const outputName = String((origin.outputs || [])[Number(rawSlot)]?.name || "").toUpperCase();
  const method = String(
    (origin.widgets || []).find((w) => w?.name === "output_method")?.value || "",
  ).toLowerCase();
  if (outputName && outputName !== "REF_VIDEO") {
    return `ref_video: connect the Loader REF_VIDEO output, not ${outputName}.`;
  }
  if (method && method !== "ref_video") {
    return `ref_video: Loader output_method is ${method}; set it to ref_video.`;
  }
  return "";
}

function inputConnected(node, name) {
  const input = (node?.inputs || []).find((inp) => inp?.name === name);
  return Boolean(input && (input.link != null ||
    (Array.isArray(input.links) && input.links.some((id) => id != null))));
}

// Mode wiring warning from live topology; empty-count checks stay in the
// backend so an unresolved external batch never false-blocks Queue all.
function readQueuerModeWarning(node, counts = null) {
  const mode = normalizeLastFrameMode(
    (node?.widgets || []).find((w) => w?.name === "last_frame_mode")?.value);
  const lastOutput = (node?.outputs || []).find(
    (out) => String(out?.name || "").toUpperCase() === "LAST_FRAME");
  return lastFrameModeWarning({
    mode,
    firstConnected: inputConnected(node, "first_frame"),
    lastConnected: inputConnected(node, "last_frame"),
    promptsConnected: inputConnected(node, "prompts"),
    lastOutputWired: Boolean(lastOutput &&
      ((Array.isArray(lastOutput.links) && lastOutput.links.length > 0) ||
        lastOutput.link != null)),
    totalLimit: counts?.totalLimit ?? node?._vseqMaxTotalLimit ?? 0,
    countsKnown: node?._vseqRestoreSettled !== false,
    firstCount: counts?.slotCounts?.[0] ?? node?._vseqSlotCounts?.[0] ?? 0,
    lastCount: counts?.slotCounts?.[1] ?? node?._vseqSlotCounts?.[1] ?? 0,
    promptCount: counts?.promptCount ?? node?._vseqPromptCount ?? 0,
    modelPreset: (node?.widgets || []).find(
      (w) => w?.name === "model_preset")?.value ?? "generic",
  });
}

function readQueuerWarning(node) {
  return [readQueuerSlotKinds(node).warning, readQueuerModeWarning(node),
    readQueuerRefWarning(node)].filter(Boolean).join(" ");
}

function isOwnSeqLoader(node) {
  if (!node) return false;
  const cls = String(node.type || node.comfyClass || "");
  return (
    cls.includes("VideoSeqLoader") ||
    typeof node.getLoaderCheckpointState === "function"
  );
}

function findConnectedLoaderNodes(queuerNode) {
  if (!queuerNode?.graph) return [];
  return computeMembers(queuerNode.graph, queuerNode).loaderNodes;
}

function findConnectedLoaderNode(queuerNode) {
  return findConnectedLoaderNodes(queuerNode)[0] || null;
}

function isGraphConfiguring(node) {
  return Boolean(
    app?.configuringGraph ||
      node?.graph?._vseqLoadingWorkflow ||
      node?.graph?._vseqSwitchingWorkflow,
  );
}

function clearLoaderPermanentFlagOnRescan(queuerNode) {
  for (const loader of findConnectedLoaderNodes(queuerNode)) {
    try {
      if (typeof loader.clearClearedFlag === "function") loader.clearClearedFlag();
      if (typeof loader.resetClearedState === "function") loader.resetClearedState();
      if ("_vseqClearedPermanently" in loader) loader._vseqClearedPermanently = false;
      if ("_vseqClearedCount" in loader) loader._vseqClearedCount = 0;
      if ("isClearedPermanently" in loader && typeof loader.isClearedPermanently !== "function") {
        loader.isClearedPermanently = false;
      }
      if (loader._vseqLoaderState && typeof loader._vseqLoaderState === "object") {
        loader._vseqLoaderState.isClearedPermanently = false;
      }
    } catch (_) {}
  }
}

function readLoaderPendingClearFromStorage(_loaderNode) {
  // Pending lists live in the snapshot now; browser storage is not a state copy.
  return null;
}

// Member Loaders only; unconnected Loaders never affect the Reset decision.
function inspectLoaderKeepSnapshotState(queuerNode) {
  const loaderNodes = findConnectedLoaderNodes(queuerNode).filter(
    (loader) => loader && !loader._vseqDisposed,
  );
  const presences = loaderNodes.map((loader) => {
    const ckptState =
      typeof loader.getLoaderCheckpointState === "function"
        ? loader.getLoaderCheckpointState()
        : null;
    const snap =
      typeof loader.getSequenceSnapshot === "function"
        ? loader.getSequenceSnapshot()
        : null;
    const directoryWidget = (loader.widgets || []).find((w) => w?.name === "directory");
    const directory = String(directoryWidget?.value || snap?.directory || ckptState?.directory || "");
    const workflowUid = readWorkflowUid(queuerNode.graph);
    const loaderUid = readNodeUid(loader, "loader");
    const checkpointLoaders = queuerNode._vseqCheckpoint?.members?.loaders || [];
    return loaderPresence({
      checkpointState: ckptState,
      snapshot: snap,
      directory,
      uploadedCount: Array.isArray(loader._vseqUploadedFiles)
        ? loader._vseqUploadedFiles.length
        : 0,
      inUploadScope: directoryInUploadScope(directory, workflowUid, loaderUid),
      checkpointReferenced: checkpointLoaders.some(
        (entry) => String(entry?.node_uid || entry?.nodeUid || entry || "") === loaderUid,
      ),
      restoreSettled: loader._vseqRestoreSettled !== false,
      clearedPermanently: Boolean(
        loader._vseqClearedPermanently || loader._vseqLoaderState?.isClearedPermanently,
      ),
      reloading: Boolean(loader._vseqReloadingSequence),
      pendingHint: Boolean(
        (typeof loader.hasReloadableSequence === "function" &&
          loader.hasReloadableSequence()) ||
        (typeof loader.hasPendingPrompts === "function" &&
          loader.hasPendingPrompts()) ||
          loader.properties?.vseq_pending_clear_sequence?.markedForDelete ||
          loader._vseqHubPendingClear?.markedForDelete ||
          readLoaderPendingClearFromStorage(loader),
      ),
    });
  });
  const activeLoaders = loaderNodes.filter(
    (_, index) => presences[index].loaded || presences[index].pending,
  );
  return {
    hasSequenceOrPending: activeLoaders.length > 0,
    activeLoaders,
    loaderNodes,
    presences,
  };
}

// The saved member Loader section is checked before deletion in case restore has not hydrated it.
async function decideResetSnapshot(queuerNode, loaderCheck) {
  if (loaderCheck.hasSequenceOrPending) {
    return { ...decideResetSnapshotAction(loaderCheck.presences), presences: loaderCheck.presences };
  }
  const doc = await fetchFullSnapshotDocument(queuerNode, "", { force: true }).catch(() => null);
  // An unreadable snapshot fails closed; only a proven empty section may be deleted.
  if (!doc) {
    const presences = loaderCheck.presences.length
      ? loaderCheck.presences.map((presence) => ({ ...presence, sectionHasSequence: true }))
      : [{ loaded: false, pending: false, sectionHasSequence: true }];
    return { ...decideResetSnapshotAction(presences), presences };
  }
  const loaderSections = doc.sections?.[HUB_SECTIONS.LOADER] || {};
  const presences = loaderCheck.loaderNodes.map((loader, index) => ({
    ...loaderCheck.presences[index],
    sectionHasSequence: loaderSectionHasSequence(
      loaderSections[readNodeUid(loader, "loader")],
    ),
  }));
  // A disconnected Loader section with a sequence is not proven empty either.
  const memberUids = new Set(loaderCheck.loaderNodes.map((l) => readNodeUid(l, "loader")));
  const orphanHasSequence = Object.entries(loaderSections).some(
    ([uid, section]) => !memberUids.has(uid) && loaderSectionHasSequence(section),
  );
  if (orphanHasSequence) {
    presences.push({ loaded: false, pending: false, sectionHasSequence: true });
  }
  return { ...decideResetSnapshotAction(presences), presences };
}

function notifyResetSnapshot(detail) {
  if (app?.extensionManager?.toast?.add) {
    app.extensionManager.toast.add({
      severity: "warn",
      summary: "VideoSeq Queuer Reset",
      detail,
      life: 4200,
    });
  } else {
    console.warn(`[VideoSeqQueuer] ${detail}`);
  }
}

function purgeWorkflowSnapshotBrowserCache(queuerNode, { preserveLoaderCache = false } = {}) {
  if (typeof window === "undefined") return;
  const wfId = resolveWorkflowIdentity(queuerNode, { createIfMissing: false });
  const uid = String(wfId?.workflow_uid || "").trim();

  for (const store of [window.sessionStorage, window.localStorage]) {
    if (!store) continue;
    try {
      const toRemove = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (!k) continue;
        if (k.startsWith("vseq_full_snapshot_v1:")) {
          if (!uid || k.includes(uid)) toRemove.push(k);
        } else if (uid && k.startsWith(`vseq_reload_state_v1:${uid}:`)) {
          if (preserveLoaderCache && k.includes(`:${uid}:${HUB_SECTIONS.LOADER}:`)) {
            continue;
          }
          toRemove.push(k);
        } else if (!preserveLoaderCache && uid && k.startsWith(`vseq_loader_cache_v3:${uid}:`)) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) store.removeItem(k);
    } catch (_) {}
  }
}

function buildLoaderSnapshotEntry(loaderNode, fallbackTotal, activeStep) {
  const loaderSnap =
    typeof loaderNode?.getSequenceSnapshot === "function"
      ? loaderNode.getSequenceSnapshot()
      : null;
  const loaderState =
    typeof loaderNode?.getLoaderCheckpointState === "function"
      ? loaderNode.getLoaderCheckpointState()
      : null;
  const pendingSeq = loaderState?.pendingSequence || null;
  const isPending = Boolean(
    pendingSeq && !loaderState?.hasActiveSequence && loaderState?.canReload,
  );
  const source = isPending ? pendingSeq : loaderSnap || loaderState || {};
  const items = Array.isArray(source.items) ? source.items : [];
  const files = items.length > 0
    ? items
    : Array.isArray(source.files)
      ? source.files
      : Array.isArray(loaderState?.files)
        ? loaderState.files
        : [];
  const entry = normalizeLoaderSection({
    directory: source.directory ?? loaderState?.directory ?? "",
    include_subfolders: source.includeSubfolders ?? source.include_subfolders ??
      loaderState?.includeSubfolders ?? false,
    file_types: source.fileTypes ?? source.file_types ?? loaderState?.fileTypes ?? "all",
    sort_order: source.sortOrder ?? source.sort_order ?? loaderState?.sortOrder ?? "natural",
    output_method: loaderState?.outputMethod ?? source.outputMethod ?? "sequence",
    // Prompt fields are part of the Loader section; omitting them here
    // emptied the live prompt folder at checkpoint save / sequence sync.
    prompt_directory: loaderState?.prompt_directory ?? source.prompt_directory ?? "",
    prompt_file: loaderState?.prompt_file ?? source.prompt_file ?? "",
    prompt_items: loaderState?.prompt_items ?? source.prompt_items ?? [],
    prompt_cleared: Boolean(loaderState?.prompt_cleared ?? source.prompt_cleared),
    // Pending prompts stay pending in Queuer-built entries and checkpoints.
    prompt_pending_clear: Boolean(loaderState?.prompt_pending_clear ?? source.prompt_pending_clear),
    pending_prompt_directory: loaderState?.pending_prompt_directory ?? source.pending_prompt_directory ?? "",
    pending_prompt_file: loaderState?.pending_prompt_file ?? source.pending_prompt_file ?? "",
    pending_prompt_items: loaderState?.pending_prompt_items ?? source.pending_prompt_items ?? [],
    sourceType: source.sourceType ?? loaderState?.sourceType ?? "local_path",
    source_label: source.source_label ?? source.sourceLabel ?? "",
    files,
    pending: isPending,
    total: files.length > 0 ? files.length : Number(source.total ?? loaderState?.total) || fallbackTotal,
    current_index: activeStep,
  });
  return { ...entry, node_uid: readNodeUid(loaderNode, "loader") };
}

function serializeViewerImagesForCheckpoint(viewerNode) {
  const rawImgs = Array.isArray(viewerNode?._viewerState?.images)
    ? viewerNode._viewerState.images
    : [];
  return rawImgs.slice(-MAX_VIEWER_CKPT_IMAGES).map((img) => {
    const url = img.url || img.fullPath || "";
    const compareUrl = img.compareUrl || img.comparePath || "";
    const out = {
      step: Number(img.step ?? img.step_index ?? 0) || undefined,
      sub: Number(img.sub ?? 0) || 0,
      source_name: img.source_name || img.sourceName || "",
      filename: img.filename || "",
      url,
      // Cache and source refs must survive the checkpoint freeze, or restored
      // frames lose their preview and look evicted.
      a_cache: img.evicted ? null : img.aCacheRel || img.aCache || null,
      a_source: img.aSource || null,
      b_source: img.bSource || null,
      b_cache: img.bCacheRel || img.bCache || null,
      audio_cache: img.audioCacheRel || img.audioCache || null,
      frame_rate: img.frameRate ?? null,
      evicted: Boolean(img.evicted),
      width: img.width ?? null,
      height: img.height ?? null,
      size_bytes: img.sizeBytes ?? img.size_bytes ?? null,
      flag: img.flag || "none",
    };
    if (compareUrl) out.compare_url = compareUrl;
    if (img.compareWidth != null) out.compare_width = img.compareWidth;
    if (img.compareHeight != null) out.compare_height = img.compareHeight;
    return out;
  });
}

function collectDownstreamState(
  queuerNode,
  checkpoint_id,
  index,
  completed_count,
  total,
  slot_counts,
) {
  const members = computeMembers(queuerNode?.graph, queuerNode);
  const loaderNodes = members.loaderNodes;
  const primaryLoader = loaderNodes[0] || null;
  const primaryLoaderSnap =
    typeof primaryLoader?.getSequenceSnapshot === "function"
      ? primaryLoader.getSequenceSnapshot()
      : null;


  const safeDisplayIdx = queueLogic.clampIndex(index, total, { allowZero: true });
  const activeStep = safeDisplayIdx > 0 ? safeDisplayIdx : 1;
  const zeroBasedIdx = queueLogic.toZeroBasedIndex(activeStep, total);

  const loaderItems = Array.isArray(primaryLoaderSnap?.items) ? primaryLoaderSnap.items : [];
  const matchedLoaderItem =
    loaderItems[zeroBasedIdx] ||
    loaderItems.find((it) => it && Number(it.index) === Number(zeroBasedIdx)) ||
    null;

  const loaderEntries = loaderNodes.map((ln) =>
    buildLoaderSnapshotEntry(ln, total, activeStep),
  );
  const loaderSummary =
    loaderEntries[0] || {
      total,
      current_index: activeStep,
    };

  const downstreamSourceLabel = loaderSummary?.source_label || "";
  const viewers = members.viewerNodes.map((n) => {
    const images = serializeViewerImagesForCheckpoint(n);
    const safeCurrentIdx =
      images.length > 0
        ? Math.max(0, Math.min(activeStep - 1, images.length - 1))
        : 0;
    return {
      node_uid: readNodeUid(n, "viewer"),
      current_index: safeCurrentIdx,
      completed_count,
      total,
      compare_mode: n.properties?.compareMode || "off",
      split_ratio:
        typeof n.properties?.splitRatio === "number" ? n.properties.splitRatio : 0.5,
      user_locked: Boolean(n.properties?.userLocked),
      frames: images,
    };
  });

  // Collect member Saver state from the node itself; never fabricate history.
  const savers = members.saverNodes.map((n) => {
    const snap = typeof n.getSaverSnapshot === "function" ? n.getSaverSnapshot() : null;
    const base = snap && typeof snap === "object" ? snap : {};
    return {
      ...base,
      node_uid: readNodeUid(n, "saver"),
      source_label: base.source_label || downstreamSourceLabel,
      stats: {
        ...(base.stats || {}),
        total_count: total,
        completed_count,
        current_index: activeStep,
        status: "checkpoint_saved",
      },
    };
  });

  const timers = {};
  for (const timerNode of members.timerNodes) {
    const timerUid = readNodeUid(timerNode, "timer");
    if (!timerUid) continue;
    const snap =
      typeof timerNode.getTimerSnapshot === "function" ? timerNode.getTimerSnapshot() : {};
    const isInterrupted =
      queuerNode?._vseqMode === MODE.STOPPING ||
      String(snap.status || "").trim().toUpperCase() === "INTERRUPT";
    timers[timerUid] = {
      ...snap,
      node_uid: timerUid,
      status: isInterrupted ? "INTERRUPT" : snap.status || "READY",
      current: activeStep,
      completed_steps: completed_count,
      total,
      compute_ms: Number(snap.compute_ms ?? snap.computeMs ?? 0) || 0,
      total_ms: Number(snap.total_ms ?? snap.totalMs ?? 0) || 0,
      eta_ms: Number(snap.eta_ms ?? snap.etaMs ?? 0) || 0,
    };
  }

  return {
    members: describeMembers(members),
    loader: {
      ...loaderSummary,
      ...(loaderEntries.length > 1 ? { loaders: loaderEntries } : {}),
    },
    queuer: {
      node_uid: readNodeUid(queuerNode, "queuer"),
      index: safeDisplayIdx,
      completed_count,
      total,
      slot_counts: [...slot_counts],
      ref_count: Math.max(0, Math.floor(Number(queuerNode._vseqRefCount) || 0)),
    },
    timers,
    viewer: { viewers },
    saver: { savers },
  };
}

async function persistCheckpointSectionsSnapshot(queuerNode, snapshot, downstream) {
  if (!queuerNode || queuerNode._vseqDisposed || queuerNode._vseqRejectedDuplicate) return;
  const memberNodeOf = (uid) =>
    (queuerNode.graph?._nodes || []).find((n) => uid && readNodeUid(n) === uid) || null;
  const write = (section, entry) => {
    const uid = entry?.node_uid || "";
    if (!uid) return Promise.resolve(false);
    return writeSnapshotSectionState(
      queuerNode,
      section,
      uid,
      { ...entry, checkpoint_id: snapshot.checkpoint_id },
      memberNodeOf(uid),
    );
  };
  await write(HUB_SECTIONS.QUEUER, {
    ...downstream.queuer,
    node_uid: readNodeUid(queuerNode, "queuer"),
    snapshot_step: snapshot.snapshot_step,
    status: "INTERRUPT",
  });
  const loaderEntries = downstream?.loader?.loaders ||
    (downstream?.loader?.node_uid ? [downstream.loader] : []);
  for (const entry of loaderEntries) await write(HUB_SECTIONS.LOADER, entry);
  for (const entry of Object.values(downstream?.timers || {})) {
    await write(HUB_SECTIONS.TIMER, entry);
  }
  for (const entry of downstream?.viewer?.viewers || []) {
    await write(HUB_SECTIONS.VIEWER, entry);
  }
  for (const entry of downstream?.saver?.savers || []) {
    await write(HUB_SECTIONS.SAVER, entry);
  }
}

function resetNodeRuntimeStateAndCacheProperties(node, section) {
  if (!node || typeof node !== "object") return;

  if (node.properties && typeof node.properties === "object") {
    delete node.properties.vseq_saver_snapshot;
    delete node.properties.checkpointId;
    delete node.properties.checkpoint_id;
    delete node.properties.vseq_last_snapshot;
  }

  if (section === HUB_SECTIONS.QUEUER) {
    if (node.properties && typeof node.properties === "object") {
      delete node.properties.vseq_queuer_snapshot;
    }
  } else if (section === HUB_SECTIONS.VIEWER) {
    if (node._viewerState && typeof node._viewerState === "object") {
      node._viewerState.images = [];
      node._viewerState.currentIndex = 0;
      node._viewerState.completedCount = 0;
      node._viewerState.total = 0;
    }
    if (typeof node.clearViewerCache === "function") {
      try {
        node.clearViewerCache();
      } catch (_) {}
    }
    if (typeof node.renderViewerUI === "function") {
      try {
        node.renderViewerUI({ images: [], currentIndex: 0, total: 0 });
      } catch (_) {}
    }
  } else if (section === HUB_SECTIONS.SAVER) {
    if (node._saverState && typeof node._saverState === "object") {
      node._saverState.historyByIndex = {};
      node._saverState.fileName = "";
      node._saverState.fullPath = "";
      node._saverState.lastPath = "";
      node._saverState.resolution = "";
      node._saverState.fileSize = "";
      node._saverState.created = "";
      node._saverState.savedCount = 0;
      node._saverState.skippedCount = 0;
    }
    if (typeof node.resetSaverState === "function") {
      try {
        node.resetSaverState();
      } catch (_) {}
    }
  } else if (section === HUB_SECTIONS.TIMER) {
    if (typeof node.resetTimerState === "function") {
      try {
        node.resetTimerState();
      } catch (_) {}
    }
  }

  node.setDirtyCanvas?.(true, true);
}

async function clearQueuerAndDownstreamNodesAndCaches(
  queuerNode,
  keepLoaderSequence,
  checkpointMembers = null,
  { skipSnapshotWrites = false } = {},
) {
  if (!queuerNode || queuerNode._vseqDisposed || queuerNode._vseqRejectedDuplicate) return "";
  const wfId = resolveWorkflowIdentity(queuerNode, { createIfMissing: false });
  const workflowUid = String(wfId?.workflow_uid || "").trim();
  const members = computeMembers(queuerNode.graph, queuerNode);
  const clears = [];

  const clearMember = (node, section, extraKeys = []) => {
    const key = buildNodeStateKey(node, section);
    clearReloadTransientState(node, section, key);
    clearSavedWorkflowViewState(node, section);
    resetNodeRuntimeStateAndCacheProperties(node, section);
    for (const k of new Set([key, ...extraKeys].filter(Boolean))) {
      clears.push({ section, nodeKey: k });
    }
  };

  clearMember(queuerNode, HUB_SECTIONS.QUEUER);
  for (const n of members.viewerNodes) clearMember(n, HUB_SECTIONS.VIEWER);
  for (const n of members.saverNodes) clearMember(n, HUB_SECTIONS.SAVER);
  for (const n of members.timerNodes) clearMember(n, HUB_SECTIONS.TIMER);
  if (!keepLoaderSequence) {
    for (const n of members.loaderNodes) clearMember(n, HUB_SECTIONS.LOADER);
  }

  // Checkpoint members that have since disconnected still lose their saved state.
  const checkpointUids = [
    ...(checkpointMembers?.viewers || []).map((uid) => [HUB_SECTIONS.VIEWER, uid]),
    ...(checkpointMembers?.savers || []).map((uid) => [HUB_SECTIONS.SAVER, uid]),
    ...(checkpointMembers?.timers || []).map((uid) => [HUB_SECTIONS.TIMER, uid]),
  ];
  for (const [section, uid] of checkpointUids) {
    if (!uid || members.memberNodeUids.has(uid)) continue;
    clears.push({ section, nodeKey: uid });
  }

  // Member runtime/UI state above is already cleared synchronously; the
  // snapshot batch and Viewer cache deletion now run concurrently. When the
  // whole snapshot file is about to be deleted, empty-section writes into it
  // are pure waste and are skipped (queued earlier writes still land first
  // because delete_file shares the same write queue).
  const snapshotClear = skipSnapshotWrites
    ? Promise.resolve(true)
    : clearSnapshotSectionsState(queuerNode, clears, { clearCheckpoint: true });

  // Reset clears member viewer scopes plus checkpoint members since disconnected.
  const viewerUids = [
    ...new Set([
      ...members.viewers,
      ...((checkpointMembers?.viewers || []).map((uid) => String(uid || "").trim())),
    ].filter(Boolean)),
  ];
  const cacheClear = workflowUid && viewerUids.length > 0
    ? clearViewerCacheEndpoint({ workflowUid, viewerUids })
    : Promise.resolve(null);
  const [, result] = await Promise.all([snapshotClear, cacheClear]);
  if (result) {
    if (!result.ok) {
      const detail = result.error || "Viewer cached previews could not be cleared; nothing was deleted.";
      if (app?.extensionManager?.toast?.add) {
        app.extensionManager.toast.add({
          severity: "warn",
          summary: "VideoSeq Viewer cache",
          detail,
          life: 4200,
        });
      } else {
        console.warn(`[VideoSeqQueuer] ${detail}`);
      }
    }
  }

  return workflowUid;
}

export function registerQueuerLogic(nodeType) {
  if (!nodeType || !nodeType.prototype) return;
  if (!nodeType.prototype._vseqQueuerUiHooked) {
    nodeType.prototype._vseqQueuerUiHooked = true;
    setupQueuerUI(nodeType);
  }

  const origAdded = nodeType.prototype.onAdded;
  const origCreated = nodeType.prototype.onNodeCreated;
  const origConfigure = nodeType.prototype.onConfigure;
  const origExecuted = nodeType.prototype.onExecuted;
  const origConnectionsChange = nodeType.prototype.onConnectionsChange;
  const origRemoved = nodeType.prototype.onRemoved;

  nodeType.prototype.onAdded = function (graph) {
    hookGraphClearForSwitchGuard(graph || this.graph);
    const ret = origAdded ? origAdded.apply(this, arguments) : undefined;
    const existing = findOtherQueuerInGraph(this, graph);
    if (existing) {
      this._vseqRejectedDuplicate = true;
      notifySingleQueuerBlocked();
      setTimeout(() => {
        try {
          (graph || this.graph)?.remove?.(this);
        } catch (_) {}
      }, 0);
    }
    return ret;
  };

  nodeType.prototype.onNodeCreated = function () {
    hookGraphClearForSwitchGuard(this.graph);
    const ret = origCreated ? origCreated.apply(this, arguments) : undefined;
    const node = this;
    if (node._vseqQueuerLogicInitialized) return ret;
    node._vseqQueuerLogicInitialized = true;

    node._vseqDisposed = false;
    node._vseqPageUnloading = false;
    node._vseqRejectedDuplicate = Boolean(findOtherQueuerInGraph(node));
    node._vseqMode = MODE.IDLE;
    node._vseqTotal = 0;
    node._vseqSlotCounts = [0, 0];
    node._vseqSlotKinds = ["empty", "empty"];
    node._vseqSlotWarning = "";
    node._vseqSlotFiles = [[], []];
    node._vseqCompletedCount = 0;
    node._vseqSnapshotMarkerStep = 0;
    node._vseqIsFinished = false;
    node._vseqPromptInFlight = false;
    node._vseqSawExecuting = false;
    node._vseqFiles = [];
    node._currentFilename = "";
    node._vseqCheckpoint = null;
    node._vseqCheckpointLoaded = false;
    node._vseqResumeArm = new CheckpointResumeArm();
    node._vseqConfirmMemory = new CheckpointConfirmMemory();
    node._vseqCheckpointLoadPromise = null;
    node._vseqCheckpointLoadToken = null;
    node._vseqRestoreSettled = false;
    node._vseqRestorePromise = null;
    node._vseqSavePromise = null;
    node._vseqResetPromise = null;
    node._vseqResetting = false;
    node._vseqQueuePromise = null;
    node._vseqInterrupted = false;
    node._vseqManualStepped = false;
    node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
    node._vseqHold = false;
    node._vseqHoldIndex = 0;
    node._vseqMaxTotalLimit = 0;
    node._vseqResumeIndex = null;
    node._vseqSaveFlashUntil = 0;
    node._vseqStepTimer = null;
    node._vseqFlashTimer = null;
    node._vseqRunId = "";
    node._vseqActivePromptId = "";
    node._vseqHoldPromptId = "";
    node._vseqManualPromptId = "";
    node._vseqRecentExecEvents = [];
    node._vseqRunSessionKey = "";
    node._vseqParkedDispatchTimer = null;

    if (node._vseqRejectedDuplicate) {
      notifySingleQueuerBlocked();
      setTimeout(() => {
        try {
          node.graph?.remove?.(node);
        } catch (_) {}
      }, 0);
      return ret;
    }

    applyQueuerSlotLabels(node);
    ensureQueuerId(node);
    resolveWorkflowIdentity(node, { createIfMissing: true });
    scheduleGraphIdentityReconcile(node);

    const emitToMembers = (name, payload, options = {}) =>
      dispatchToMembers(name, payload, node, {
        runId: node._vseqRunId || "",
        ...options,
      });

    const getWidget = (name) =>
      Array.isArray(node.widgets) ? node.widgets.find((w) => w && w.name === name) : null;

    // The live run also lives in the module-level session registry, so a
    // workflow switch that destroys this node cannot stall Queue All: the
    // recreated Queuer adopts the session and keeps dispatching.
    const runSessionKey = () =>
      node._vseqRunSessionKey ||
      queuerRunSessionKey(readWorkflowUid(node.graph), readNodeUid(node, "queuer"));
    const sessionPatch = (patch = {}) => ({
      mode: node._vseqMode,
      total: node._vseqTotal,
      slotCounts: [...node._vseqSlotCounts],
      index: node._getIndex(),
      completed: node._vseqCompletedCount,
      checkpoint: node._vseqCheckpoint,
      snapshotMarkerStep: node._vseqSnapshotMarkerStep,
      ...patch,
    });
    const syncRunSession = (patch = {}) => {
      const key = runSessionKey();
      if (!key) return null;
      node._vseqRunSessionKey = key;
      return queuerRunSessions.update(key, sessionPatch(patch));
    };
    const beginRunSession = () => {
      const workflowUid = readWorkflowUid(node.graph);
      const queuerUid = readNodeUid(node, "queuer");
      const key = queuerRunSessionKey(workflowUid, queuerUid);
      if (!key) return null;
      node._vseqRunSessionKey = key;
      return queuerRunSessions.begin({
        workflowUid,
        queuerUid,
        runId: node._vseqRunId,
        ...sessionPatch(),
      });
    };
    const endRunSession = () => {
      const key = runSessionKey();
      if (key) queuerRunSessions.end(key);
    };
    // app.queuePrompt queues the active graph only; dispatching while this
    // workflow is switched away would queue the wrong workflow.
    const isGraphActive = () => !app?.graph || !node.graph || app.graph === node.graph;

    const syncUniformDependents = () => {
      const uniformW = getWidget("uniform_max_side");
      const targetW = getWidget("target_max_side");
      const propW = getWidget("proportional_only");
      const enabled = Boolean(uniformW?.value);

      for (const w of [targetW, propW]) {
        if (!w) continue;
        w.disabled = !enabled;
        w.computedDisabled = !enabled;
        if (w.options && typeof w.options === "object") {
          w.options.disabled = !enabled;
        }
        if (w.inputEl) {
          w.inputEl.disabled = !enabled;
          w.inputEl.style.opacity = enabled ? "1" : "0.38";
          w.inputEl.style.pointerEvents = enabled ? "auto" : "none";
        }
      }

      if (targetW && !targetW._vseqDrawWrapped && typeof targetW.draw === "function") {
        targetW._vseqDrawWrapped = true;
        const origDraw = targetW.draw;
        targetW.draw = function (ctx) {
          const prevAlpha = ctx.globalAlpha;
          if (this.disabled) ctx.globalAlpha = prevAlpha * 0.38;
          try {
            return origDraw.apply(this, arguments);
          } finally {
            ctx.globalAlpha = prevAlpha;
          }
        };
      }

      node.setDirtyCanvas?.(true, true);
    };
    node._vseqSyncUniformDependents = syncUniformDependents;

    const wrapWidgetCallbacks = () => {
      for (const name of ["uniform_max_side", "index", "total", "last_frame_mode", "model_preset"]) {
        const w = getWidget(name);
        if (!w || w._vseqWrapped) continue;
        w._vseqWrapped = true;
        const origCb = w.callback;
        w.callback = function () {
          const r = origCb ? origCb.apply(this, arguments) : undefined;
          if (name === "uniform_max_side") syncUniformDependents();
          else if (name === "index") pushView();
          else syncSequenceFromLoader();
          return r;
        };
      }
    };

    // A wired total is an optional cap, so its live source value must be resolved through links.
    const resolveOutputValue = (origin, outputName, depth = 0) => {
      if (!origin || depth > 8) return 0;
      const cls = String(origin.type || origin.comfyClass || "");
      if (cls.includes("Reroute") || outputName === "") {
        const input = (origin.inputs || []).find((inp) => inp?.link != null);
        if (!input) return 0;
        const link =
          typeof node.graph?.links?.get === "function"
            ? node.graph.links.get(input.link)
            : node.graph?.links?.[input.link];
        const next = link ? node.graph?.getNodeById?.(link.origin_id) : null;
        const nextName = next?.outputs?.[link?.origin_slot]?.name || "";
        return resolveOutputValue(next, nextName, depth + 1);
      }
      if (cls.includes("VideoSeqLoader") && outputName === "TOTAL") {
        const snapTotal = Number(origin.getSequenceSnapshot?.()?.total);
        const stateTotal = Number(origin.getLoaderCheckpointState?.()?.total);
        const total = snapTotal > 0 ? snapTotal : stateTotal;
        return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
      }
      if (cls.includes("VideoSeqQueuer") && outputName === "MAX_TOTAL") {
        return Math.max(0, Math.floor(Number(origin._vseqTotal) || 0));
      }
      const widgets = Array.isArray(origin.widgets) ? origin.widgets : [];
      const named = widgets.find(
        (w) => String(w?.name || "").toLowerCase() === String(outputName).toLowerCase(),
      );
      const numeric = named || widgets.find((w) => Number.isFinite(Number(w?.value)));
      const value = Number(numeric?.value);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    };

    const isTotalConnected = () =>
      (node.inputs || []).some((inp) => inp?.name === "total" && inp.link != null);

    const getTotalLimit = () => {
      const input = (node.inputs || []).find((inp) => inp?.name === "total");
      if (input?.link != null && node.graph) {
        const link =
          typeof node.graph.links?.get === "function"
            ? node.graph.links.get(input.link)
            : node.graph.links?.[input.link];
        const origin = link ? node.graph.getNodeById?.(link.origin_id) : null;
        const outputName = origin?.outputs?.[link?.origin_slot]?.name || "";
        return resolveOutputValue(origin, outputName);
      }
      const w = getWidget("total");
      const v = w ? Number(w.value) : 0;
      return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
    };

    node._getIndex = () => {
      const w = getWidget("index");
      const val = w ? Number(w.value) : 0;
      return Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
    };

    node._setIndex = (nextIdx, { allowZero = true } = {}) => {
      const w = getWidget("index");
      if (!w) return;
      w.value = queueLogic.clampIndex(nextIdx, node._vseqTotal || 999999, { allowZero });
      if (typeof w.callback === "function") w.callback(w.value);
    };

    const captureTransientAndSavedView = () => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate) return;
      // Pre-restore zero state must never overwrite the view a reopen will read.
      if (!node._vseqRestoreSettled) return;
      const savedCkpt = node._vseqCheckpoint || null;
      const viewPayload = {
        index: node._getIndex(),
        completedCount: node._vseqCompletedCount,
        total: node._vseqTotal,
        slotCounts: [...node._vseqSlotCounts],
        snapshotMarkerStep: savedCkpt ? node._vseqSnapshotMarkerStep : 0,
        isFinished: Boolean(node._vseqIsFinished),
        checkpointLoaded: Boolean(savedCkpt && node._vseqCheckpointLoaded),
        hold: Boolean(node._vseqHold),
        holdIndex: node._vseqHoldIndex || 0,
        resumeIndex: node._vseqResumeIndex ?? null,
        filename: node._currentFilename || "",
        hasCheckpoint: Boolean(savedCkpt),
        checkpoint: savedCkpt,
      };
      const nodeKey = buildNodeStateKey(node, HUB_SECTIONS.QUEUER);
      writeReloadTransientState(node, HUB_SECTIONS.QUEUER, viewPayload, nodeKey);
      captureSavedWorkflowViewState(node, HUB_SECTIONS.QUEUER, viewPayload);
    };

    const QUEUER_TOOLTIPS = {
      first_frame: "First frames: Loader IMAGE/SEQUENCE or an IMAGE batch.",
      last_frame: "Last frames from a second Loader; used in slot mode.",
      ref_video: "Reference videos: Loader REF_VIDEO (output_method ref_video) or a video path string.",
      REF_VIDEO: "Output: Current reference video path string.",
      FIRST_FRAME: "Output: First frame of the current segment.",
      LAST_FRAME: "Output: Last frame (slot/next modes; chained minimax anchor segments). None otherwise: wire directly to the model end-frame input; do not put Scale or other IMAGE nodes in between, they fail on None.",
      last_frame_mode: "none: no last frame. next: next first_frame item is the last frame. chained: previous segment last frame starts the next. slot: last_frame input.",
      model_preset: "generic: Wan, LTX, FramePack, Hunyuan, CogVideoX and other models, no anchoring. minimax: chained segments re-anchor to the first frame every 3rd segment (wire LAST_FRAME directly to the model end-frame input (no Scale node in between: other segments carry None)).",
      uniform_max_side: "On: size FIRST_FRAME (and LAST_FRAME) to target_max_side before the model. Off: native size passes through; set model width/height to the frame size or it may stretch/crop.",
      target_max_side: "Long-side cap when uniform_max_side is on; set to the model long side (e.g. 1280 for 720p-class). Smaller frames are never upscaled.",
      proportional_only: "On (recommended): keep aspect ratio, align to a multiple of 16 by centre crop, LAST_FRAME cover-cropped to the FIRST_FRAME canvas. Off: centre-crop to a square target_max_side canvas.",
    };
    const applyQueuerTooltips = () => {
      for (const slot of [...(node.inputs || []), ...(node.outputs || [])]) {
        const tip = QUEUER_TOOLTIPS[slot?.name];
        if (tip && slot.tooltip !== tip) slot.tooltip = tip;
      }
      for (const name of ["last_frame_mode", "model_preset", "uniform_max_side", "target_max_side", "proportional_only"]) {
        const w = getWidget(name);
        if (!w) continue;
        w.tooltip = QUEUER_TOOLTIPS[name];
        if (w.options && typeof w.options === "object") {
          w.options.tooltip = QUEUER_TOOLTIPS[name];
        }
      }
    };

    const pushView = () => {
      if (node._vseqDisposed || typeof node.renderQueuerUI !== "function") return;
      applyQueuerSlotLabels(node);
      applyQueuerTooltips();
      const slotState = readQueuerSlotKinds(node);
      node._vseqSlotKinds = slotState.kinds;
      node._vseqSlotWarning = [slotState.warning, readQueuerModeWarning(node),
        readQueuerRefWarning(node)].filter(Boolean).join(" ");
      wrapWidgetCallbacks();
      attachMemberParamWatchers(node, HUB_SECTIONS.QUEUER);
      syncUniformDependents();
      node.renderQueuerUI(
        queueLogic.buildViewModel({
          mode: node._vseqMode,
          index: node._getIndex(),
          completedCount: node._vseqCompletedCount,
          total: node._vseqTotal,
          slotCounts: node._vseqSlotCounts,
          slotKinds: node._vseqSlotKinds,
          promptCount: node._vseqPromptCount || 0,
          refCount: node._vseqRefCount || 0,
          lastFrameMode: normalizeLastFrameMode(getWidget("last_frame_mode")?.value),
          slotWarning: node._vseqSlotWarning,
          maxTotalLimit: node._vseqMaxTotalLimit || 0,
          maxTotalConnected: isTotalConnected(),
          truncated: Boolean(node._vseqBackendTruncated),
          filename: node._currentFilename,
          checkpoint: node._vseqCheckpoint,
          checkpointLoaded: Boolean(node._vseqCheckpoint && node._vseqCheckpointLoaded),
          isFinished: node._vseqIsFinished,
          mismatchMessage: node._vseqMismatchMessage,
          checkpointHint: node._vseqCheckpointHint || "",
          saveJustSaved: Date.now() < (node._vseqSaveFlashUntil || 0),
          snapshotMarkerStep: node._vseqCheckpoint ? node._vseqSnapshotMarkerStep : 0,
          hold: Boolean(node._vseqHold),
          holdIndex: node._vseqHoldIndex || 0,
          promptInFlight: Boolean(node._vseqPromptInFlight),
          blockedDuplicate: Boolean(node._vseqRejectedDuplicate),
        interrupted: Boolean(node._vseqInterrupted),
        manualStepped: Boolean(node._vseqManualStepped),
        restoring: !node._vseqRestoreSettled,
        resetting: Boolean(node._vseqResetting),
        }),
      );
      captureTransientAndSavedView();
    };
    node._pushView = pushView;

    const stopTimers = () => {
      if (node._vseqStepTimer) {
        clearTimeout(node._vseqStepTimer);
        node._vseqStepTimer = null;
      }
    };

    // The arm object is authoritative; the boolean only mirrors it for view state.
    const syncArmMirror = () => {
      node._vseqCheckpointLoaded = node._vseqResumeArm.isArmedFor(node._vseqCheckpoint);
    };

    // Explicit actions run in click order; only earlier actions are awaited.
    const waitForCheckpointActions = async ({ restore = true, save = true, reset = true, queue = true } = {}) => {
      const pending = [
        restore && node._vseqRestorePromise,
        save && node._vseqSavePromise,
        reset && node._vseqResetPromise,
        queue && node._vseqQueuePromise,
      ].filter(Boolean);
      await Promise.allSettled(pending);
    };

    const resetToFreshInitialState = () => {
      stopTimers();
      endRunSession();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.IDLE;
      node._vseqHold = false;
      node._vseqHoldIndex = 0;
      node._vseqResumeIndex = null;
      node._vseqCompletedCount = 0;
      node._vseqSnapshotMarkerStep = 0;
      node._vseqIsFinished = false;
      node._vseqCheckpoint = null;
      node._vseqConfirmMemory?.clear();
      node._vseqResumeArm.disarm({ clearCheckpoint: true });
      syncArmMirror();
      node._vseqInterrupted = false;
      node._vseqManualStepped = false;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      node._currentFilename = "";
      node._setIndex(0, { allowZero: true });
    };

    const applyRestoredSnapshotState = (ckpt, total, { loaded = true, keepArmEpoch = false } = {}) => {
      const safeTotal = total > 0 ? total : Math.max(1, Number(ckpt.total) || 1);
      // A restored index of zero stays zero; it is not progress.
      const restoredIdx = queueLogic.clampIndex(ckpt.index, safeTotal, { allowZero: true });
      const rawCompleted = Number(ckpt.completed_count ?? ckpt.completedCount ?? 0);
      const restoredCompleted = Math.max(0, Math.min(safeTotal, rawCompleted));
      const rawStep = Number(ckpt.snapshot_step ?? ckpt.snapshotStep ?? 0);
      const restoredStep = Math.max(
        0,
        Math.min(safeTotal, rawStep > 0 ? rawStep : restoredIdx),
      );

      stopTimers();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.IDLE;
      node._vseqHold = false;
      node._vseqHoldIndex = 0;
      node._vseqResumeIndex = null;
      node._vseqIsFinished = false;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      node._vseqCheckpoint = ckpt;
      if (loaded) {
        if (!(keepArmEpoch && node._vseqResumeArm.isArmedFor(ckpt))) {
          node._vseqResumeArm.arm(ckpt);
        }
      } else node._vseqResumeArm.noteRestoreLoaded(ckpt);
      syncArmMirror();
      node._vseqInterrupted = false;
      node._vseqManualStepped = false;
      node._vseqSnapshotMarkerStep = restoredStep;
      node._vseqTotal = safeTotal;
      if (Array.isArray(ckpt.slot_counts) && ckpt.slot_counts.some((c) => Number(c) > 0)) {
        node._vseqSlotCounts = [0, 1].map((i) =>
          Math.max(0, Math.floor(Number(ckpt.slot_counts[i]) || 0)),
        );
      }
      node._setIndex(restoredIdx, { allowZero: true });
      node._vseqCompletedCount = restoredCompleted;
      const saverUid = ckpt.members?.savers?.[0] || "";
      const saverLast = (saverUid && ckpt.savers?.[saverUid]?.last_image?.filename) || "";
      node._currentFilename = ckpt.filename || saverLast || "";
      return { restoredIdx, restoredCompleted, restoredStep, restoredTotal: safeTotal };
    };

    const applyInterruptedStateWithoutCheckpoint = (viewData) => {
      if (!viewData || typeof viewData !== "object") return false;
      const total = Math.max(0, Math.floor(Number(viewData.total ?? 0) || 0));
      const idx = queueLogic.clampIndex(viewData.index ?? 0, total || 999999, { allowZero: true });
      stopTimers();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.IDLE;
      node._vseqTotal = total;
      if (Array.isArray(viewData.slotCounts)) {
        node._vseqSlotCounts = [0, 1].map((i) =>
          Math.max(0, Math.floor(Number(viewData.slotCounts[i]) || 0)),
        );
      }
      node._vseqCompletedCount = Math.max(
        0,
        Math.min(
          total || 999999,
          Number(viewData.completedCount ?? viewData.completed_count ?? 0) || 0,
        ),
      );
      node._vseqSnapshotMarkerStep = 0;
      node._vseqIsFinished = Boolean(viewData.isFinished ?? viewData.is_finished);
      node._vseqHold = Boolean(
        viewData.hold || viewData.holdType === "last" || viewData.holdType === "next",
      );
      node._vseqHoldIndex = node._vseqHold
        ? Math.max(1, Math.floor(Number(viewData.holdIndex) || idx || 1))
        : 0;
      node._vseqResumeIndex = viewData.resumeIndex != null ? Number(viewData.resumeIndex) : null;
      node._currentFilename = String(viewData.filename || "");
      node._vseqCheckpoint = null;
      node._vseqResumeArm.disarm({ clearCheckpoint: true });
      syncArmMirror();
      node._vseqInterrupted = String(viewData.status || "").toUpperCase() === "INTERRUPT";
      node._vseqManualStepped = false;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      node._setIndex(idx, { allowZero: true });
      return true;
    };

    const recheckMismatchWhenSequenceChanges = (seqState) => {
      const ckpt = node._vseqCheckpoint;
      if (!ckpt) {
        node._vseqMismatchMessage = "";
        node._vseqCheckpointHint = "";
        return false;
      }
      const confirmed = node._vseqConfirmMemory.isConfirmed(ckpt, seqState);
      const check = queueLogic.validateCheckpointAgainstSequence(ckpt, {
        ...seqState,
        confirmed,
      });
      // Display only, per member Loader: a pending list hints the same for
      // every slot, whether clearing it moved the effective total or not.
      const notice = checkpointDisplayNotice({
        check,
        plan: planCheckpointRestore(ckpt, seqState),
        checkpoint: ckpt,
        confirmed,
      });
      if (!notice.mismatchMessage && !notice.checkpointHint && check.valid) {
        // A sequence resync never resets progress or the arm while a run is live.
        const idle = node._vseqMode === MODE.IDLE && !node._vseqPromptInFlight;
        const hadNotice = Boolean(node._vseqMismatchMessage || node._vseqCheckpointHint);
        if (idle && hadNotice && node._vseqResumeArm.isArmedFor(ckpt)) {
          applyRestoredSnapshotState(ckpt, seqState.total || ckpt.total, { keepArmEpoch: true });
        }
        node._vseqMismatchMessage = "";
        node._vseqCheckpointHint = "";
        return true;
      }
      node._vseqMismatchMessage = notice.mismatchMessage || (notice.checkpointHint ? "" : MSG_SEQ_MISMATCH);
      node._vseqCheckpointHint = notice.checkpointHint;
      return false;
    };

    const readSingleSlotData = async (slotIndex, allowPendingReload = false, memberLoader = null) => {
      const source = getSlotSource(node, slotIndex);
      const origin = memberLoader || source.origin;
      if (!origin) {
        return {
          files: [], count: 0, loaderState: null, externalBatch: false,
          kind: source.kind, unsupportedType: source.unsupportedType,
        };
      }

      const ownLoader = isOwnSeqLoader(origin);
      // The member Loader is the wired source; classify by its connected
      // output name, with output_method as the restore-time fallback.
      const { kind, unsupportedType } = source.origin === origin
        ? source
        : classifyQueuerSlotSource({
            ownLoader,
            outputMethod: (origin.widgets || [])
              .find((w) => w?.name === "output_method")?.value || "",
          });
      if (kind === "unsupported") {
        return {
          files: [], count: 0, loaderState: null, externalBatch: false,
          kind, unsupportedType,
        };
      }
      const loaderState =
        ownLoader && typeof origin.getLoaderCheckpointState === "function"
          ? origin.getLoaderCheckpointState()
          : null;
      const snap =
        ownLoader && typeof origin.getSequenceSnapshot === "function"
          ? origin.getSequenceSnapshot()
          : null;

      if (ownLoader) {
        const hasActiveSeq = Boolean(
          loaderState?.hasActiveSequence ||
            (Array.isArray(snap?.items) && snap.items.length > 0) ||
            (Array.isArray(snap?.files) && snap.files.length > 0) ||
            String(snap?.directory || "").trim(),
        );
        const hasReloadPending = Boolean(
          loaderState?.canReload || origin.hasReloadableSequence?.(),
        );

        if (
          !allowPendingReload &&
          !hasActiveSeq &&
          (loaderState?.isClearedPermanently || hasReloadPending)
        ) {
          return { files: [], count: 0, loaderState, externalBatch: false, kind, unsupportedType };
        }

        const snapItems =
          Array.isArray(snap?.items) && snap.items.length > 0
            ? snap.items
            : Array.isArray(snap?.files) && snap.files.length > 0
              ? snap.files
              : hasActiveSeq && Array.isArray(loaderState?.files) && loaderState.files.length > 0
                ? loaderState.files
                : [];

        if (snapItems.length > 0) {
          return { files: snapItems, count: snapItems.length, loaderState, externalBatch: false, kind, unsupportedType };
        }

        const dir = String(
          snap?.directory || (hasActiveSeq ? loaderState?.directory : "") || "",
        ).trim();
        if (dir) {
          try {
            const res = await listImages({
              dir,
              types: snap?.fileTypes || snap?.file_types || loaderState?.fileTypes || "all",
              subdirs: Boolean(
                snap?.includeSubfolders ??
                  snap?.include_subfolders ??
                  loaderState?.includeSubfolders,
              ),
              sort: snap?.sortOrder || snap?.sort_order || loaderState?.sortOrder || "natural",
            });
            const files =
              Array.isArray(res?.items) && res.items.length > 0
                ? res.items
                : Array.isArray(res?.files)
                  ? res.files
                  : [];
            return { files, count: files.length, loaderState, externalBatch: false, kind, unsupportedType };
          } catch (_) {}
        }

        return { files: [], count: 0, loaderState, externalBatch: false, kind, unsupportedType };
      }

      const reportedCount = Math.max(
        0,
        Math.floor(Number(origin?._vseqBatchCount ?? origin?.batchCount ?? 0) || 0),
      );
      const ckptSlotArr = node._vseqCheckpoint?.slot_counts || node._vseqCheckpoint?.slotCounts;
      const ckptSlotCnt = Math.max(0, Math.floor(Number(ckptSlotArr?.[slotIndex]) || 0));
      const count = reportedCount > 0 ? reportedCount : ckptSlotCnt;
      // Third-party IMAGE counts as a tensor batch, STRING as a sequence
      // list; idle has no payload, so both count by report/checkpoint and
      // the first executed slot_counts corrects them.
      return {
        files: count > 0 ? Array.from({ length: count }, () => "__image_input__") : [],
        count,
        loaderState: null,
        externalBatch: true,
        kind,
        unsupportedType,
      };
    };

    const syncLoaderSnapshotFromEvent = async (detail = {}) => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate) return;
      const activeQueuer = findActiveQueuerNode(node);
      if (!activeQueuer || activeQueuer !== node) return;
      const connectedLoaders = findConnectedLoaderNodes(node);
      const targetLoader =
        connectedLoaders.find(
          (ln) => detail?.nodeUid && readNodeUid(ln, "loader") === detail.nodeUid,
        ) ||
        connectedLoaders.find(
          (ln) => detail?.nodeId != null && String(ln.id) === String(detail.nodeId),
        ) ||
        null;
      if (!targetLoader) return;
      const entry = buildLoaderSnapshotEntry(
        targetLoader,
        node._vseqTotal,
        queueLogic.clampIndex(node._getIndex(), node._vseqTotal, { allowZero: false }) || 1,
      );
      await writeSnapshotSectionState(
        node,
        HUB_SECTIONS.LOADER,
        entry.node_uid,
        entry,
        targetLoader,
      );
    };

    const syncSequenceFromLoader = async ({
      allowPendingReload = false,
      persistLoader = false,
      eventDetail = null,
      authoritative = false,
    } = {}) => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate) return null;
      // A sequence resync never rewrites the bounds of a live run.
      if (node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING) {
        return null;
      }
      const members = computeMembers(node.graph, node);
      const slots = await Promise.all([
        readSingleSlotData(0, allowPendingReload, members.loaders.get(1)?.node || null),
        readSingleSlotData(1, allowPendingReload, members.loaders.get(2)?.node || null),
      ]);
      // Reference videos count like a third slot but keep slot_counts
      // two-wide; ref_count rides beside it in sections/checkpoints.
      const refSlot = members.refLoader?.node
        ? await readSingleSlotData(2, allowPendingReload, members.refLoader.node)
        : null;
      let refCount = refSlot ? refSlot.count : 0;
      if (!refCount && inputConnected(node, "ref_video") && !members.refLoader) {
        // Third-party path string: one video unless a checkpoint froze more.
        refCount = Math.max(1, Math.floor(Number(node._vseqCheckpoint?.ref_count) || 0));
      }
      if (!refCount && members.refLoader && node._vseqCheckpoint?.ref_count) {
        refCount = Math.floor(Number(node._vseqCheckpoint.ref_count) || 0);
      }
      node._vseqRefCount = refCount;
      if (
        node._vseqDisposed ||
        node._vseqMode === MODE.AUTO_RUNNING ||
        node._vseqMode === MODE.STOPPING
      ) {
        return null;
      }

      const readSlotCounts = slots.map((s) => s.count);
      const slotFiles = slots.map((s) => s.files);
      // A restore, connection, or remount resync must not collapse the
      // total under interrupted progress when a still-connected slot
      // cannot be resolved right now (external passthrough source, a
      // Loader still restoring). Sequence-changed and Rescan resyncs are
      // authoritative and may drop a slot to zero.
      const connectedSlots = [1, 2].map((slot) => {
        const input = (node.inputs || []).find(
          (inp) => inp?.name === queuerSlotInputName(slot),
        );
        return Boolean(
          input &&
            (input.link != null ||
              (Array.isArray(input.links) && input.links.some((id) => id != null))),
        );
      });
      node._vseqSlotKinds = slots.map((slot) => slot.kind || "empty");
      const slotKindWarning = slots.map((slot, i) => slot.kind === "unsupported"
        ? `${queuerSlotInputName(i + 1)}: unsupported input type (${slot.unsupportedType}).` : "")
        .filter(Boolean).join(" ");
      const hasProgress = queuerProgressIsNonEmpty({
        completedCount: node._vseqCompletedCount,
        index: node._getIndex(),
        interrupted: node._vseqInterrupted,
        isFinished: node._vseqIsFinished,
        hold: node._vseqHold,
        checkpoint: node._vseqCheckpoint,
      });
      const slotCounts = authoritative
        ? readSlotCounts
        : preserveUnresolvedSlotCounts({
            slotCounts: readSlotCounts,
            previousSlotCounts: node._vseqSlotCounts,
            connectedSlots,
            hasProgress,
          });
      for (let i = 0; i < 2; i += 1) {
        if (slotCounts[i] > readSlotCounts[i] && slotFiles[i].length === 0) {
          slotFiles[i] = node._vseqSlotFiles?.[i] || [];
        }
      }
      const primaryFiles = slotFiles.find((arr) => arr.length > 0) || [];
      // Prompt count folds into the mode total; slot_counts stays
      // two-wide (first/last) for snapshot compatibility.
      let promptCount = 0;
      const promptLoaderNode = members.promptLoader?.node || null;
      if (promptLoaderNode) {
        promptCount = Math.max(0, Math.floor(Number(promptLoaderNode._vseqPromptTotal) || 0));
        if (!promptCount) {
          const dirWidget = (promptLoaderNode.widgets || []).find((w) => w?.name === "prompt_directory");
          const dir = String(dirWidget?.value || "").trim();
          if (dir) {
            const res = await listPrompts(dir);
            if (res?.ok) promptCount = Math.max(0, Math.floor(Number(res.total) || 0));
          }
        }
      }
      node._vseqPromptCount = promptCount;
      const maxTotalLimit = getTotalLimit();
      // Mode warning needs the just-read counts (chained + a multi-image
      // first_frame sequence), so it is composed here, not with slot kinds.
      node._vseqSlotWarning = [
        slotKindWarning,
        readQueuerModeWarning(node, { slotCounts, promptCount, totalLimit: maxTotalLimit }),
        readQueuerRefWarning(node),
      ].filter(Boolean).join(" ");
      node._vseqMaxTotalLimit = maxTotalLimit;
      const lastFrameMode = normalizeLastFrameMode(
        getWidget("last_frame_mode")?.value);
      const effectiveTotal = queueLogic.computeEffectiveMaxTotal(
        slotCounts, maxTotalLimit, lastFrameMode, promptCount, refCount);
      const loaderState = slots.find((s) => s.loaderState)?.loaderState || null;
      const hasExternalBatchInput = slots.some((s) => s.externalBatch);

      const ckpt = node._vseqCheckpoint;
      const ckptSlotCounts = Array.isArray(ckpt?.slot_counts)
        ? [0, 1].map((i) => Math.max(0, Math.floor(Number(ckpt.slot_counts[i]) || 0)))
        : null;
      // While member Loaders are still restoring, an empty read must not erase
      // the checkpoint display; the sequence-changed resync corrects it.
      const preserveCheckpoint =
        effectiveTotal === 0 && ckpt && Number(ckpt.total) > 0 &&
        !slotCounts.some((c) => c > 0) && !refCount;
      node._vseqSlotCounts =
        preserveCheckpoint && ckptSlotCounts?.some((c) => c > 0) ? ckptSlotCounts : slotCounts;
      node._vseqBackendTruncated = maxTotalLimit > 0 &&
        modeLongest({ mode: lastFrameMode, slotCounts, promptCount, refCount }) > maxTotalLimit;
      node._vseqSlotFiles = slotFiles;
      node._vseqFiles = primaryFiles;

      const hasAnyLoaderInput = slotCounts.some((c) => c > 0) || promptCount > 0 || refCount > 0 || Boolean(loaderState);
      if (preserveCheckpoint) {
        node._vseqTotal = Math.floor(Number(ckpt.total) || 0);
      } else if (
        effectiveTotal > 0 ||
        !node._vseqCheckpointLoaded ||
        hasAnyLoaderInput ||
        allowPendingReload
      ) {
        node._vseqTotal = effectiveTotal;
      }

      const loaderSections = findConnectedLoaderNodes(node).map((ln) =>
        buildLoaderSnapshotEntry(ln, effectiveTotal, 1),
      );
      const stateObj = {
        files: primaryFiles,
        loaderSections,
        total: node._vseqTotal,
        slotCounts: node._vseqSlotCounts,
        slotKinds: node._vseqSlotKinds,
        promptCount,
        refCount,
        lastFrameMode,
        slotWarning: node._vseqSlotWarning,
        slotFiles,
        maxTotal: maxTotalLimit,
        maxTotalLimit,
        longestSlot: modeLongest({ mode: lastFrameMode, slotCounts, promptCount, refCount }),
        totalCapped: maxTotalLimit > 0 &&
          modeLongest({ mode: lastFrameMode, slotCounts, promptCount, refCount }) > maxTotalLimit,
        loaderState,
        rawTotal: effectiveTotal,
        checkpointPreserved: preserveCheckpoint,
        hasExternalBatchInput,
        allowAfterClearReload: allowPendingReload,
      };

      recheckMismatchWhenSequenceChanges(stateObj);
      pushView();

      // A Loader Clear already writes its own section; persisting it again
      // here rewrote the whole snapshot a second time and made Clear feel
      // slow in multi-node workflows. Other sequence changes still persist.
      const loaderCleared = ["cleared", "prompts_cleared"].includes(eventDetail?.reason);
      if (persistLoader && !loaderCleared && (effectiveTotal > 0 || hasAnyLoaderInput)) {
        await syncLoaderSnapshotFromEvent(eventDetail);
      }

      return stateObj;
    };
    node._vseqSyncSequence = syncSequenceFromLoader;

    const confirmGradedMatch = (check) => {
      if (!check.needsConfirm) return check.valid;
      const accepted = typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(`VideoSequencer: ${check.reason}`)
        : false;
      return accepted;
    };

    // Member Loaders only; a pending list is graded as a candidate, never as loaded.
    const planCheckpointRestore = (ckpt, seqState) => {
      const sections = Array.isArray(seqState?.loaderSections) ? seqState.loaderSections : [];
      return planCheckpointLoaderRestore(
        ckpt,
        findConnectedLoaderNodes(node).map((loader, index) => {
          const nodeUid = readNodeUid(loader, "loader");
          const entry = sections.find(
            (section) => String(section?.node_uid || section?.nodeUid || "") === nodeUid,
          ) || sections[index] || null;
          return {
            nodeUid,
            active: entry && !entry.pending ? entry : null,
            pending: entry?.pending ? entry : null,
            // Prompt state rides the same entry, pending image or not.
            prompt: entry,
          };
        }),
      );
    };

    const resolveCheckpointSequenceState = async (ckpt) => {
      let seqState = await syncSequenceFromLoader({ allowPendingReload: false });
      if (!seqState || node._vseqDisposed) {
        return { ok: false, reloaded: false, seqState, reason: MSG_SEQ_MISMATCH };
      }
      // Grade active and pending lists first; a blocked or declined plan reloads nothing.
      const plan = planCheckpointRestore(ckpt, seqState);
      if (plan.action === "blocked") {
        return { ok: false, reloaded: false, seqState, reason: plan.reason, plan };
      }
      // A confirmation persisted in the snapshot answers the same dialog
      // after refresh/reopen; only a changed manifest asks again.
      const alreadyConfirmed = node._vseqConfirmMemory.isConfirmed(ckpt, seqState);
      const confirmed = alreadyConfirmed || (plan.action === "confirm" &&
        confirmGradedMatch({ needsConfirm: true, reason: plan.reason }));
      if (plan.action === "confirm" && !confirmed) {
        return { ok: false, reloaded: false, seqState, reason: plan.reason, plan };
      }
      // Reload only the planned pending lists, exactly like each Reload button.
      let reloaded = false;
      for (const uid of plan.reloadNodeUids) {
        const loader = findConnectedLoaderNodes(node).find(
          (candidate) => readNodeUid(candidate, "loader") === uid,
        );
        const restored = loader && typeof loader.onReloadSequenceClicked === "function"
          ? Boolean(await loader.onReloadSequenceClicked())
          : false;
        if (!restored || node._vseqDisposed) {
          return {
            ok: false,
            reloaded,
            seqState,
            reason: CHECKPOINT_SEQUENCE_NOT_FOUND,
            plan,
          };
        }
        reloaded = true;
      }
      if (reloaded) {
        seqState = await syncSequenceFromLoader({ allowPendingReload: false });
        if (!seqState || node._vseqDisposed) {
          return { ok: false, reloaded, seqState, reason: MSG_SEQ_MISMATCH, plan };
        }
      }
      // The flag also restores pending prompts once the graded plan has
      // passed; a permanent prompt clear never reaches here (the plan
      // blocks), and a planned restore that fails must not resume
      // promptless.
      let promptsRestored = false;
      const plannedPromptUids = new Set(plan.promptReloadNodeUids || []);
      for (const loader of findConnectedLoaderNodes(node)) {
        const uid = readNodeUid(loader, "loader");
        const restored = typeof loader.restorePendingPrompts === "function"
          ? Boolean(await loader.restorePendingPrompts())
          : false;
        if (restored) promptsRestored = true;
        if (plannedPromptUids.has(uid) && !restored) {
          return {
            ok: false,
            reloaded,
            seqState,
            reason: "Pending prompts could not be restored; checkpoint cannot resume. Reload the prompts or Reset.",
            plan,
          };
        }
      }
      if (promptsRestored) {
        reloaded = true;
        seqState = await syncSequenceFromLoader({ allowPendingReload: false });
        if (!seqState || node._vseqDisposed) {
          return { ok: false, reloaded, seqState, reason: MSG_SEQ_MISMATCH, plan };
        }
      }
      // Totals and slots are rechecked against the now-active sequences.
      const check = queueLogic.validateCheckpointAgainstSequence(ckpt, {
        ...seqState,
        confirmed,
      });
      if (check.valid) {
        if (confirmed && node._vseqConfirmMemory.record(ckpt, seqState)) {
          void persistQueuerSectionSnapshot({ action: "checkpoint_confirm" });
        }
        return { ok: true, reloaded, seqState, confirmed, plan };
      }
      if (check.needsConfirm && (alreadyConfirmed || confirmGradedMatch(check))) {
        if (node._vseqConfirmMemory.record(ckpt, seqState)) {
          void persistQueuerSectionSnapshot({ action: "checkpoint_confirm" });
        }
        return { ok: true, reloaded, seqState, confirmed: true, plan };
      }
      return { ok: false, reloaded, seqState, reason: check.reason || MSG_SEQ_MISMATCH, plan };
    };

    const readInterruptedFallbackState = async (mode) => {
      const nodeKey = buildNodeStateKey(node, HUB_SECTIONS.QUEUER);
      const secView = await readSnapshotSectionState(node, HUB_SECTIONS.QUEUER, nodeKey);
      if (secView && typeof secView === "object" && (secView.total > 0 || secView.index > 0)) {
        return {
          index: secView.index ?? 0,
          completedCount: secView.completed ?? secView.completed_count ?? 0,
          total: secView.total ?? 0,
          slotCounts: secView.slot_counts ?? [0, 0],
          isFinished: String(secView.status || "").toUpperCase() === "FINISHED",
          status: secView.status || "",
          activePromptId: secView.active_prompt_id || secView.activePromptId || "",
          runId: secView.run_id || secView.runId || "",
          filename: "",
        };
      }
      // Adoption may have replaced the UID during the section read; rekey the view reads.
      const freshKey = buildNodeStateKey(node, HUB_SECTIONS.QUEUER);
      if (mode === HUB_RESTORE_MODES.RELOAD || mode === HUB_RESTORE_MODES.UNSAVED_REOPEN) {
        const reloadView = readReloadTransientState(node, HUB_SECTIONS.QUEUER, freshKey);
        if (reloadView) return reloadView;
      }
      if (mode === HUB_RESTORE_MODES.SAVED_REOPEN) {
        const savedView = restoreSavedWorkflowViewState(node, HUB_SECTIONS.QUEUER);
        if (savedView) return savedView;
      }
      return null;
    };

    const runHubCheckpointLoad = async (token, { keepIdle = true } = {}) => {
      // A live run adopted after a workflow switch outranks every restore.
      if (await adoptRunSession()) return node._vseqCheckpoint;
      // A load started before the flag, save, Reset, or Queue All must not
      // land afterwards and disarm the resume or reset a live run.
      const stale = () =>
        node._vseqDisposed ||
        !node._vseqResumeArm.restoreLoadIsCurrent(token) ||
        node._vseqMode === MODE.AUTO_RUNNING ||
        node._vseqMode === MODE.STOPPING ||
        node._vseqPromptInFlight;
      const identityKey = () =>
        `${resolveWorkflowIdentity(node, { createIfMissing: false }).workflow_uid}:` +
        `${readNodeUid(node, "queuer")}`;
      // Progress already on this node outranks a restore re-read: a
      // remount or configure refire (wheel zoom rebuilding the node DOM)
      // must never regress interrupted work or reset it on a miss.
      const existingProgress = () => ({
        completedCount: node._vseqCompletedCount,
        index: node._getIndex(),
        total: node._vseqTotal,
        interrupted: node._vseqInterrupted,
        isFinished: node._vseqIsFinished,
        hold: node._vseqHold,
        checkpoint: node._vseqCheckpoint,
      });

      // Identity settles first; an empty read before adoption must never clear progress.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await waitForSnapshotIdentity(node);
        if (stale()) return node._vseqCheckpoint;
        const before = identityKey();
        if (before.startsWith(":")) return null;
        const ckpt = await loadCheckpointSnapshot({ node });
        if (stale()) return node._vseqCheckpoint;
        // Adoption landed mid-read, so the empty result belongs to the old identity.
        if (identityKey() !== before && attempt === 0) continue;
        // Unsaved reopen: live Queuer params win over the widget values.
        const liveQueuerSection = await syncMemberParams(node, HUB_SECTIONS.QUEUER);
        // A persisted graded-match confirmation answers the dialog again
        // after refresh/reopen, so the same moved sequence is not re-asked.
        if (liveQueuerSection?.checkpoint_confirm) {
          node._vseqConfirmMemory.restore(liveQueuerSection.checkpoint_confirm);
        }
        if (stale()) return node._vseqCheckpoint;

        if (ckpt && typeof ckpt === "object") {
          if (queuerRestoreWouldRegress(existingProgress(), ckpt)) {
            // Keep the checkpoint for the flag, keep the live progress.
            node._vseqCheckpoint = ckpt;
            node._vseqResumeArm.noteRestoreLoaded(ckpt);
            syncArmMirror();
            pushView();
            return node._vseqCheckpoint;
          }
          const plan = queuerRestorePlan({ checkpoint: ckpt });
          applyRestoredSnapshotState(ckpt, plan.total, { loaded: false });
          pushView();
          // Recheck now that the persisted confirmation is restored, so a
          // confirmed moved sequence shows no repeat hint after reopen.
          void syncSequenceFromLoader({ allowPendingReload: false });
          emitToMembers(HUB_EVENTS.RESTORE_SNAPSHOT_STATE, {
            nodeId: node.id,
            checkpointId: ckpt.checkpoint_id || "",
            checkpoint: ckpt,
            index: node._getIndex(),
            current: node._vseqSnapshotMarkerStep,
            snapshotStep: node._vseqSnapshotMarkerStep,
            completed: node._vseqCompletedCount,
            completedCount: node._vseqCompletedCount,
            total: node._vseqTotal,
            waitingQueueAll: true,
            timer: ckpt.timer || null,
            timers: ckpt.timers || null,
            members: ckpt.members || null,
            loader: ckpt.loader || null,
            viewer: ckpt.viewer || null,
            saver: ckpt.saver || null,
            source_labels: ckpt.source_labels || null,
            sourceLabels: ckpt.source_labels || null,
          });
          return node._vseqCheckpoint;
        }

        // The live section is authoritative in every restore mode, like Timer and Viewer.
        const interruptedView = await readInterruptedFallbackState(
          getWorkflowRestoreMode(node),
        );
        if (stale()) return node._vseqCheckpoint;
        if (identityKey() !== before && attempt === 0) continue;
        if (
          String(interruptedView?.status || "").toUpperCase() === "RUNNING" &&
          (await adoptRunSession({ fromSection: interruptedView }))
        ) {
          return node._vseqCheckpoint;
        }
        const plan = queuerRestorePlan({ interrupted: interruptedView });
        if (plan.source === "interrupted") {
          if (queuerRestoreWouldRegress(existingProgress(), interruptedView)) {
            pushView();
            return node._vseqCheckpoint;
          }
          if (applyInterruptedStateWithoutCheckpoint(interruptedView)) {
            pushView();
            return null;
          }
        }
        break;
      }

      if (queuerProgressIsNonEmpty(existingProgress())) {
        // Section and checkpoint miss never overwrite non-empty progress.
        pushView();
        return node._vseqCheckpoint;
      }
      if (keepIdle) {
        resetToFreshInitialState();
      } else {
        node._vseqCheckpoint = null;
        node._vseqResumeArm.disarm({ clearCheckpoint: true });
        syncArmMirror();
      }
      pushView();
      return node._vseqCheckpoint;
    };

    // Same-epoch loads share one flight; configure forces a fresh read after identity restore.
    const loadHubCheckpoint = ({ keepIdle = true, force = false } = {}) => {
      const inFlight = node._vseqCheckpointLoadPromise;
      if (
        inFlight &&
        !force &&
        node._vseqCheckpointLoadToken?.epoch === node._vseqResumeArm.epoch
      ) {
        return inFlight;
      }
      const token = node._vseqResumeArm.beginRestoreLoad();
      node._vseqCheckpointLoadToken = token;
      const promise = runHubCheckpointLoad(token, { keepIdle }).finally(() => {
        if (token.seq === node._vseqResumeArm.loadSeq) {
          node._vseqRestoreSettled = true;
          pushView();
        }
        if (node._vseqCheckpointLoadPromise === promise) {
          node._vseqCheckpointLoadPromise = null;
          node._vseqCheckpointLoadToken = null;
        }
      });
      node._vseqCheckpointLoadPromise = promise;
      return promise;
    };
    node._vseqLoadHubCheckpoint = loadHubCheckpoint;

    const persistQueuerSectionSnapshot = async (extra = {}) => {
      captureTransientAndSavedView();
      const wfId = resolveWorkflowIdentity(node, { createIfMissing: true });
      if (!wfId.workflow_uid) return;
      const nodeKey = buildNodeStateKey(node, HUB_SECTIONS.QUEUER);
      await writeSnapshotSectionState(
        node,
        HUB_SECTIONS.QUEUER,
        nodeKey,
        {
          node_id: String(node.id ?? ""),
          index: node._getIndex(),
          completed_count: node._vseqCompletedCount,
          total: node._vseqTotal,
          slot_counts: [...node._vseqSlotCounts],
          ref_count: node._vseqRefCount || 0,
          hold: Boolean(node._vseqHold),
          hold_mode: node._vseqHold ? "current" : "",
          hold_index: node._vseqHoldIndex || 0,
          snapshot_step: node._vseqCheckpoint ? node._vseqSnapshotMarkerStep : 0,
          status: node._vseqIsFinished
            ? "FINISHED"
            : node._vseqInterrupted
              ? "INTERRUPT"
              : node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING
                ? "RUNNING"
                : "IDLE",
          active_prompt_id: node._vseqActivePromptId || "",
          run_id: node._vseqRunId || "",
          ...(node._vseqConfirmMemory?.serialize()
            ? { checkpoint_confirm: node._vseqConfirmMemory.serialize() }
            : {}),
          ...extra,
        },
        node,
      );
    };

    // Hold is one switch locking the current frame for manual parameter reruns.
    const holdPayload = (action, extra = {}) => {
      const index = queueLogic.clampIndex(
        node._vseqHoldIndex || node._getIndex() || node._vseqCompletedCount || 1,
        node._vseqTotal || 1,
        { allowZero: false },
      );
      const slotIndices = queueLogic.slotIndicesForStep(index, node._vseqSlotCounts);
      return {
        nodeId: node.id,
        action,
        hold: Boolean(node._vseqHold),
        holdRerun: action === "rerun",
        isRepeatRun: action === "rerun",
        kind: "hold",
        holdMode: node._vseqHold ? "current" : null,
        hold_mode: node._vseqHold ? "current" : null,
        index,
        current: index,
        completed: node._vseqCompletedCount,
        completedCount: node._vseqCompletedCount,
        total: node._vseqTotal,
        slotIndices,
        slot_indices: slotIndices,
        ...extra,
      };
    };

    const enterHold = () => {
      if (
        node._vseqDisposed ||
        node._vseqRejectedDuplicate ||
        node._vseqHold ||
        node._vseqPromptInFlight ||
        node._vseqMode === MODE.AUTO_RUNNING ||
        node._vseqMode === MODE.STOPPING ||
        node._vseqTotal <= 0
      ) {
        return;
      }
      const current = node._vseqIsFinished
        ? node._vseqTotal
        : node._getIndex() || node._vseqCompletedCount || 1;
      node._vseqHold = true;
      node._vseqHoldIndex = queueLogic.clampIndex(current, node._vseqTotal, {
        allowZero: false,
      });
      node._vseqResumeIndex = null;
      node._setIndex(node._vseqHoldIndex, { allowZero: false });
      pushView();
      persistQueuerSectionSnapshot({ action: "hold_enter" });
      emitToMembers(HUB_EVENTS.HOLD_CHANGE, holdPayload("enter"));
    };

    const releaseHold = () => {
      if (node._vseqDisposed || !node._vseqHold) return;
      const index = queueLogic.clampIndex(
        node._vseqHoldIndex || node._getIndex() || 1,
        node._vseqTotal || 1,
        { allowZero: false },
      );
      node._vseqHold = false;
      node._vseqHoldIndex = 0;
      node._vseqResumeIndex = null;
      node._setIndex(index, { allowZero: false });
      pushView();
      persistQueuerSectionSnapshot({ action: "hold_release" });
      emitToMembers(HUB_EVENTS.HOLD_CHANGE, holdPayload("release", { index, current: index }));
    };

    const finishRun = () => {
      stopTimers();
      endRunSession();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.IDLE;
      node._vseqCompletedCount = node._vseqTotal;
      node._vseqIsFinished = true;
      node._vseqInterrupted = false;
      node._vseqManualStepped = false;
      pushView();
      persistQueuerSectionSnapshot({ action: "queue_end" });
      emitToMembers(HUB_EVENTS.QUEUE_END, {
        nodeId: node.id,
        total: node._vseqTotal,
        completed: node._vseqCompletedCount,
        completedCount: node._vseqCompletedCount,
      });
      node._vseqActivePromptId = "";
      node._vseqRunId = "";
    };

    const interruptRun = (reason = "stopped") => {
      stopTimers();
      endRunSession();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      const wasBusy =
        node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING;
      node._vseqMode = MODE.IDLE;
      if (wasBusy) {
        node._vseqInterrupted = true;
        node._vseqManualStepped = false;
        // The current frame finished before the stop took effect.
        node._vseqCompletedCount = Math.max(
          node._vseqCompletedCount,
          Math.min(node._vseqTotal, node._getIndex()),
        );
      }
      pushView();
      if (wasBusy) {
        persistQueuerSectionSnapshot({ action: "queue_interrupt", reason });
        emitToMembers(HUB_EVENTS.QUEUE_INTERRUPT, {
          nodeId: node.id,
          total: node._vseqTotal,
          completed: node._vseqCompletedCount,
          completedCount: node._vseqCompletedCount,
          current: node._getIndex(),
          reason,
        });
      }
      node._vseqActivePromptId = "";
      node._vseqRunId = "";
    };

    const handleClaimedExecEvent = (type, promptId) => {
      if (!promptId || node._vseqDisposed) return;
      // A finished claim that is no longer the active prompt is a duplicate
      // terminal (or the executing-event fallback already committed it).
      const claim = promptClaims.claimOf(promptId);
      if (
        claim?.state === "finished" &&
        promptId !== node._vseqActivePromptId &&
        promptId !== node._vseqHoldPromptId &&
        promptId !== node._vseqManualPromptId
      ) {
        return;
      }
      if (type === "execution_start") {
        queuerRunSessions.noteStarted(promptId);
        promptClaims.markState(promptId, "running");
        emitPromptClaimed(promptId, "started", {
          kind:
            promptId === node._vseqHoldPromptId
              ? "hold"
              : promptId === node._vseqManualPromptId
                ? "manual"
                : "queue_all",
          startedAt: Date.now(),
        });
        return;
      }
      if (type === "execution_success") {
        queuerRunSessions.noteTerminal(promptId, type);
        if (promptId === node._vseqHoldPromptId || node._vseqHold) {
          commitCurrentStepDone(promptId);
          return;
        }
        if (promptId === node._vseqManualPromptId) {
          promptClaims.finish(promptId);
          emitPromptClaimed(promptId, "finished", { kind: "manual", outcome: "success" });
          node._vseqManualPromptId = "";
          pushView();
          return;
        }
        if (node._vseqMode === MODE.STOPPING) {
          promptClaims.finish(promptId);
          emitPromptClaimed(promptId, "finished", { outcome: "success" });
          node._vseqPromptInFlight = false;
          interruptRun("stopped_after_step");
          return;
        }
        if (
          node._vseqMode === MODE.AUTO_RUNNING &&
          (node._vseqPromptInFlight || promptId === node._vseqActivePromptId)
        ) {
          commitCurrentStepDone(promptId);
        }
        return;
      }
      if (type === "execution_error" || type === "execution_interrupted") {
        queuerRunSessions.noteTerminal(promptId, type);
        const kind =
          promptId === node._vseqHoldPromptId
            ? "hold"
            : promptId === node._vseqManualPromptId
              ? "manual"
              : "queue_all";
        promptClaims.finish(promptId);
        emitPromptClaimed(promptId, "finished", { kind, outcome: type });
        if (kind === "hold") node._vseqHoldPromptId = "";
        if (kind === "manual") node._vseqManualPromptId = "";
        node._vseqPromptInFlight = false;
        if (kind === "queue_all") interruptRun("execution_abort");
        else pushView();
      }
    };

    const replayBufferedExecEvents = (promptId) => {
      const buffered = node._vseqRecentExecEvents.filter((evt) => evt.promptId === promptId);
      node._vseqRecentExecEvents = node._vseqRecentExecEvents.filter(
        (evt) => evt.promptId !== promptId,
      );
      for (const evt of buffered) {
        if (evt.type !== "execution_start") handleClaimedExecEvent(evt.type, promptId);
      }
    };

    const emitPromptClaimed = (promptId, phase, extra = {}) => {
      emitToMembers(
        HUB_EVENTS.PROMPT_CLAIMED,
        {
          nodeId: node.id,
          promptId,
          phase,
          kind: extra.kind || "queue_all",
          hold: Boolean(node._vseqHold),
          holdRerun: extra.kind === "hold",
          isRepeatRun: extra.kind === "hold",
          index: node._vseqHold ? node._vseqHoldIndex || node._getIndex() : node._getIndex(),
          current: node._getIndex(),
          completed: node._vseqCompletedCount,
          completedCount: node._vseqCompletedCount,
          total: node._vseqTotal,
          ...extra,
        },
        { promptId },
      );
    };

    const listQueueEntries = async () => {
      const queue = await comfyGetJson("/queue");
      return [
        ...(Array.isArray(queue?.queue_running) ? queue.queue_running : []),
        ...(Array.isArray(queue?.queue_pending) ? queue.queue_pending : []),
      ];
    };

    const submitClaimedPrompt = async () => {
      const submittedAt = Date.now();
      const expectedIndex = node._getIndex();
      const members = computeMembers(node.graph, node);
      const memberNodeUids = [...members.memberNodeUids];
      const beforeIds = new Set(
        (await listQueueEntries()).map((entry) => String(entry?.[1] || "")).filter(Boolean),
      );
      if (node._vseqDisposed || node._vseqMode !== MODE.AUTO_RUNNING) return "";

      // app.queuePrompt hides the prompt_id, so capture it at the api layer.
      const apiObj = app?.api || api;
      const originalQueuePrompt = apiObj?.queuePrompt;
      const captured = [];
      const matchesSubmit = (args) => {
        const body = args?.[1]?.output || args?.[1]?.prompt || null;
        if (!body || !promptContainsNode(body, node.id, "VideoSeqQueuer")) return false;
        const index = promptNodeInput(body, node.id, "index");
        return index == null || Number(index) === Number(expectedIndex);
      };
      let wrapper = null;
      if (typeof originalQueuePrompt === "function") {
        wrapper = async function (...args) {
          const result = await originalQueuePrompt.apply(this, args);
          const promptId = extractPromptId(result);
          if (promptId && matchesSubmit(args)) captured.push(promptId);
          return result;
        };
        try {
          apiObj.queuePrompt = wrapper;
        } catch (_) {
          wrapper = null;
        }
      }

      let result;
      try {
        result = await app.queuePrompt(0, 1);
      } finally {
        if (wrapper && apiObj.queuePrompt === wrapper) {
          apiObj.queuePrompt = originalQueuePrompt;
        }
      }

      let promptId = extractPromptId(result) || captured[0] || "";
      if (!promptId) {
        const fresh = (await listQueueEntries()).filter(
          (entry) => entry?.[1] && !beforeIds.has(String(entry[1])),
        );
        const hit = fresh.find(
          (entry) =>
            promptContainsNode(entry, node.id, "VideoSeqQueuer") &&
            Number(promptNodeInput(entry, node.id, "index") ?? expectedIndex) ===
              Number(expectedIndex),
        );
        promptId = hit ? String(hit[1]) : "";
      }
      if (!promptId) return "";

      registerPromptClaim(promptId, node._vseqRunId, {
        workflowUid: readWorkflowUid(node.graph),
        sourceNodeUid: readNodeUid(node, "queuer"),
        memberNodeUids,
        index: expectedIndex,
      });
      node._vseqActivePromptId = promptId;
      queuerRunSessions.noteSubmitted(runSessionKey(), promptId, { index: expectedIndex });
      if (!node._vseqDisposed) persistQueuerSectionSnapshot({ action: "queue_submit" });
      const started = node._vseqRecentExecEvents.find(
        (evt) => evt.promptId === promptId && evt.type === "execution_start",
      );
      emitPromptClaimed(promptId, started ? "started" : "submitted", {
        submittedAt,
        startedAt: started?.at || 0,
      });
      if (started) promptClaims.markState(promptId, "running");
      return promptId;
    };

    const parkDispatchUntilActive = () => {
      if (node._vseqParkedDispatchTimer) return;
      node._vseqParkedDispatchTimer = setInterval(() => {
        if (node._vseqDisposed || node._vseqMode !== MODE.AUTO_RUNNING) {
          clearInterval(node._vseqParkedDispatchTimer);
          node._vseqParkedDispatchTimer = null;
          return;
        }
        if (isGraphActive() && !node._vseqPromptInFlight) {
          clearInterval(node._vseqParkedDispatchTimer);
          node._vseqParkedDispatchTimer = null;
          triggerNextPrompt();
        }
      }, 400);
    };

    const triggerNextPrompt = () => {
      if (
        node._vseqDisposed ||
        node._vseqRejectedDuplicate ||
        node._vseqHold ||
        node._vseqMode !== MODE.AUTO_RUNNING ||
        node._vseqPromptInFlight
      ) {
        return;
      }
      if (!isGraphActive()) {
        // Switched away: never queue the other workflow. The session keeps
        // pendingDispatch, and dispatch resumes on return (watcher here if
        // this node survives, adoption if it is recreated).
        syncRunSession({ pendingDispatch: true });
        parkDispatchUntilActive();
        return;
      }
      node._vseqPromptInFlight = true;
      node._vseqSawExecuting = false;
      if (typeof app?.queuePrompt !== "function") {
        node._vseqPromptInFlight = false;
        interruptRun("queue_prompt_unavailable");
        return;
      }
      submitClaimedPrompt()
        .then((promptId) => {
          if (node._vseqDisposed) return;
          if (!promptId) {
            node._vseqPromptInFlight = false;
            console.warn(
              "[VideoSeqQueuer] queuePrompt returned no claimable prompt_id; run stopped.",
            );
            interruptRun("prompt_id_unavailable");
            return;
          }
          replayBufferedExecEvents(promptId);
        })
        .catch(() => {
          node._vseqPromptInFlight = false;
          interruptRun("queue_prompt_failed");
        });
    };

    const scheduleNextPrompt = () => {
      stopTimers();
      const delaySec = Number(getWidget("delay_sec")?.value);
      const cooldownMs = Number.isFinite(delaySec) && delaySec > 0 ? delaySec * 1000 : 0;
      node._vseqStepTimer = setTimeout(
        () => {
          node._vseqStepTimer = null;
          triggerNextPrompt();
        },
        Math.max(STEP_DELAY_MS, cooldownMs),
      );
    };

    const commitCurrentStepDone = (promptId = "") => {
      if (node._vseqDisposed) return;
      const finishedPromptId = promptId || node._vseqActivePromptId || node._vseqHoldPromptId;
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      if (finishedPromptId) {
        promptClaims.finish(finishedPromptId);
        emitPromptClaimed(finishedPromptId, "finished", {
          kind: node._vseqHold ? "hold" : "queue_all",
          outcome: "success",
        });
      }
      if (finishedPromptId === node._vseqActivePromptId) node._vseqActivePromptId = "";
      if (finishedPromptId === node._vseqHoldPromptId) node._vseqHoldPromptId = "";
      if (finishedPromptId === node._vseqManualPromptId) node._vseqManualPromptId = "";

      if (node._vseqHold) {
        node._vseqMode = MODE.IDLE;
        pushView();
        persistQueuerSectionSnapshot({ action: "hold_rerun" });
        emitToMembers(
          HUB_EVENTS.HOLD_RERUN,
          holdPayload("rerun", { phase: "finished", promptId: finishedPromptId }),
          { promptId: finishedPromptId },
        );
        return;
      }

      if (node._vseqMode === MODE.STOPPING) {
        interruptRun("stopped_after_step");
        return;
      }

      if (node._vseqMode !== MODE.AUTO_RUNNING) return;

      const plan = queueLogic.planAfterStepCompleted({
        activeIndex: node._getIndex(),
        total: node._vseqTotal,
      });
      node._vseqCompletedCount = plan.completedCount;
      queuerRunSessions.noteStepCommitted(runSessionKey(), {
        index: plan.nextIndex || node._getIndex(),
        completed: plan.completedCount,
      });

      if (plan.action === "done") {
        finishRun();
        return;
      }

      node._setIndex(plan.nextIndex, { allowZero: false });
      pushView();
      persistQueuerSectionSnapshot({ action: "queue_tick" });
      emitToMembers(HUB_EVENTS.QUEUE_TICK, {
        nodeId: node.id,
        current: plan.nextIndex,
        completed: node._vseqCompletedCount,
        completedCount: node._vseqCompletedCount,
        total: node._vseqTotal,
        slotIndices: queueLogic.slotIndicesForStep(plan.nextIndex, node._vseqSlotCounts),
        slot_indices: queueLogic.slotIndicesForStep(plan.nextIndex, node._vseqSlotCounts),
        slotCounts: [...node._vseqSlotCounts],
        maxTotalLimit: node._vseqMaxTotalLimit || 0,
      });
      scheduleNextPrompt();
    };


    // Adopt the live Queue All session after a workflow switch recreated
    // this node. Terminal outcomes buffered while switched away commit
    // here; a still-running prompt is waited on; a committed step whose
    // dispatch was parked dispatches now that this graph is back.
    const adoptSessionFromSection = (section, workflowUid, queuerUid) => {
      const promptId = String(section?.activePromptId || section?.active_prompt_id || "");
      if (!promptId || !workflowUid || !queuerUid) return null;
      const session = queuerRunSessions.begin({
        workflowUid,
        queuerUid,
        runId: section.runId || section.run_id || generateCompactUid(),
        mode: MODE.AUTO_RUNNING,
        total: section.total,
        slotCounts: section.slotCounts || section.slot_counts,
        index: section.index,
        completed: section.completedCount ?? section.completed,
        checkpoint: node._vseqCheckpoint,
        snapshotMarkerStep: node._vseqSnapshotMarkerStep,
      });
      if (!session) return null;
      if (!promptClaims.claimOf(promptId)) {
        const members = computeMembers(node.graph, node);
        registerPromptClaim(promptId, session.runId, {
          workflowUid,
          sourceNodeUid: queuerUid,
          memberNodeUids: [...members.memberNodeUids],
          index: session.index,
          state: "running",
        });
      }
      queuerRunSessions.noteSubmitted(session.key, promptId, { index: session.index });
      return session;
    };

    const verifyAdoptedPrompt = async (promptId, attempt = 0) => {
      if (node._vseqDisposed || node._vseqActivePromptId !== promptId) return;
      if (node._vseqMode !== MODE.AUTO_RUNNING && node._vseqMode !== MODE.STOPPING) return;
      const session = queuerRunSessions.getByPrompt(promptId);
      if (session?.terminalType) {
        handleClaimedExecEvent(session.terminalType, promptId);
        return;
      }
      let entry = null;
      try {
        entry = await lookupPromptEntry(promptId);
      } catch (_) {
        entry = null;
      }
      if (node._vseqDisposed || node._vseqActivePromptId !== promptId) return;
      const fresh = queuerRunSessions.getByPrompt(promptId);
      if (fresh?.terminalType) {
        handleClaimedExecEvent(fresh.terminalType, promptId);
        return;
      }
      // A queue tuple means the prompt is still queued or running: wait.
      if (Array.isArray(entry)) return;
      if (entry && typeof entry === "object") {
        const statusStr = String(entry.status?.status_str || entry.status?.status || "");
        if (statusStr === "error" || entry.status?.completed === false && statusStr) {
          queuerRunSessions.noteTerminal(promptId, "execution_error");
          handleClaimedExecEvent("execution_error", promptId);
        } else {
          queuerRunSessions.noteTerminal(promptId, "execution_success");
          handleClaimedExecEvent("execution_success", promptId);
        }
        return;
      }
      // Not in queue or history and no terminal arrived: recheck a few
      // times, then stop visibly instead of stalling in Stop state forever.
      if (attempt < 3) {
        setTimeout(() => verifyAdoptedPrompt(promptId, attempt + 1), 1500);
        return;
      }
      node._vseqMismatchMessage =
        "The in-flight prompt was lost across the workflow switch; run stopped. Queue All to continue.";
        node._vseqCheckpointHint = "";
      interruptRun("prompt_lost_after_switch");
      pushView();
    };

    const adoptRunSession = async ({ fromSection = null } = {}) => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate || node._vseqHold) return false;
      if (node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING) {
        return true;
      }
      // Identity settles first: a forked copy must never adopt the run.
      await waitForSnapshotIdentity(node);
      if (node._vseqDisposed || node._vseqMode !== MODE.IDLE) {
        return node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING;
      }
      const workflowUid = readWorkflowUid(node.graph);
      const queuerUid = readNodeUid(node, "queuer");
      let session = queuerRunSessions.get(workflowUid, queuerUid);
      if (!session && fromSection) {
        session = adoptSessionFromSection(fromSection, workflowUid, queuerUid);
      }
      if (!session || session.total <= 0) return false;
      node._vseqRunSessionKey = session.key;
      node._vseqMode = session.mode === MODE.STOPPING ? MODE.STOPPING : MODE.AUTO_RUNNING;
      node._vseqRunId = session.runId || node._vseqRunId;
      node._vseqTotal = session.total;
      node._vseqSlotCounts = [...session.slotCounts];
      node._vseqCompletedCount = Math.min(session.total, session.completed);
      if (session.checkpoint) node._vseqCheckpoint = session.checkpoint;
      node._vseqSnapshotMarkerStep = session.snapshotMarkerStep || 0;
      node._vseqInterrupted = false;
      node._vseqIsFinished = false;
      node._vseqManualStepped = false;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      node._vseqActivePromptId = session.activePromptId || "";
      node._vseqPromptInFlight = Boolean(session.activePromptId && !session.terminalType);
      node._vseqRestoreSettled = true;
      node._setIndex(session.index || session.completed + 1, { allowZero: false });
      pushView();
      persistQueuerSectionSnapshot({ action: "queue_adopt" });
      const plan = planRunSessionAdoption(session);
      if (node._vseqMode === MODE.STOPPING && !session.activePromptId) {
        if (node._vseqCompletedCount >= node._vseqTotal) finishRun();
        else interruptRun("stopped_after_switch");
      } else if (plan.action === "commit" || plan.action === "interrupt") {
        handleClaimedExecEvent(plan.type || "execution_success", plan.promptId);
      } else if (plan.action === "dispatch") {
        scheduleNextPrompt();
      } else if (plan.action === "finish") {
        finishRun();
      } else if (plan.action === "wait") {
        verifyAdoptedPrompt(plan.promptId);
      }
      return true;
    };
    node._vseqAdoptRunSession = adoptRunSession;
    node._vseqSyncRunSessionOnRemove = () => {
      const pendingDispatch =
        node._vseqMode === MODE.AUTO_RUNNING &&
        !node._vseqPromptInFlight &&
        !node._vseqActivePromptId &&
        node._vseqCompletedCount < node._vseqTotal;
      syncRunSession({ pendingDispatch });
    };

    const failRestoreOrMismatch = (reason = MSG_SEQ_MISMATCH) => {
      stopTimers();
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.IDLE;
      node._vseqResumeArm.disarm();
      node._vseqCheckpointLoaded = false;
      node._vseqCompletedCount = 0;
      node._vseqSnapshotMarkerStep = 0;
      node._currentFilename = "";
      node._setIndex(0, { allowZero: true });
      node._vseqMismatchMessage = reason || MSG_SEQ_MISMATCH;
      node._vseqCheckpointHint = "";
      pushView();
      return false;
    };

    const emitCheckpointResume = (ckpt, total, extra = {}) => {
      markExplicitCheckpointResume(node, ckpt);
      // Frozen member params land before progress restore and section writes.
      applyCheckpointMemberParams(node, ckpt);
      const { restoredIdx, restoredCompleted, restoredStep, restoredTotal } =
        applyRestoredSnapshotState(ckpt, total);
      pushView();
      persistQueuerSectionSnapshot({ action: "checkpoint_resume" });
      const resume = resumeStartIndex(ckpt, restoredTotal);
      const detail = {
        nodeId: node.id,
        checkpointId: ckpt.checkpoint_id || "",
        checkpoint: ckpt,
        index: restoredIdx,
        startIndex: resume.startIndex,
        current: restoredStep,
        startStep: restoredStep,
        snapshotStep: restoredStep,
        completed: restoredCompleted,
        completedCount: restoredCompleted,
        total: restoredTotal,
        resumed: true,
        isCheckpointResume: true,
        waitingQueueAll: true,
        timer: ckpt.timer || null,
        timers: ckpt.timers || null,
        members: ckpt.members || null,
        loader: ckpt.loader || null,
        viewer: ckpt.viewer || null,
        saver: ckpt.saver || null,
        ...extra,
      };
      emitToMembers(HUB_EVENTS.CHECKPOINT_RESUME, detail);
      emitToMembers(HUB_EVENTS.RESTORE_SNAPSHOT_STATE, detail);
      return true;
    };

    const runSaveCheckpoint = async () => {
      await waitForCheckpointActions({ save: false });
      if (node._vseqDisposed) return;
      const gate = canSaveCheckpoint({
        mode: node._vseqMode,
        interrupted: node._vseqInterrupted,
        finished: node._vseqIsFinished,
        manualStepped: node._vseqManualStepped,
        hasCheckpoint: Boolean(node._vseqCheckpoint),
        promptInFlight: node._vseqPromptInFlight,
        hold: Boolean(node._vseqHold),
        total: node._vseqTotal,
        completed: node._vseqCompletedCount,
      });
      if (!gate.ok) {
        node._vseqMismatchMessage = gate.reason;
        node._vseqCheckpointHint = "";
        pushView();
        try {
          app?.extensionManager?.toast?.add?.({
            severity: "warn",
            summary: "VideoSeq Queuer",
            detail: gate.reason,
            life: 5000,
          });
        } catch (_) {}
        return;
      }
      const wfId = resolveWorkflowIdentity(node, { createIfMissing: true });
      if (!wfId.workflow_uid) return;
      const now = Date.now();
      const idx = node._vseqIsFinished
        ? node._vseqTotal
        : queueLogic.clampIndex(node._getIndex(), node._vseqTotal, { allowZero: false });
      const completed = Math.max(0, Math.min(node._vseqTotal, idx));
      const checkpoint_id = `ckpt_${idx}_${now}`;
      const downstream = collectDownstreamState(
        node,
        checkpoint_id,
        idx,
        completed,
        node._vseqTotal,
        node._vseqSlotCounts,
      );
      const snapshot = {
        checkpoint_id,
        updated_at: now,
        index: idx,
        completed,
        completed_count: completed,
        snapshot_step: idx,
        total: node._vseqTotal,
        slot_counts: [...node._vseqSlotCounts],
        ref_count: node._vseqRefCount || 0,
        ...downstream,
      };
      const persisted = await saveCheckpointSnapshot(snapshot, node);
      if (!persisted || node._vseqDisposed) return;
      node._vseqCompletedCount = completed;
      node._vseqCheckpoint = persisted;
      // A just-saved checkpoint is armed for the next Queue All only.
      node._vseqResumeArm.arm(persisted);
      syncArmMirror();
      node._vseqSnapshotMarkerStep = idx;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      await persistCheckpointSectionsSnapshot(node, persisted, downstream);
      node._vseqSaveFlashUntil = Date.now() + SAVE_FLASH_MS;
      if (node._vseqFlashTimer) clearTimeout(node._vseqFlashTimer);
      node._vseqFlashTimer = setTimeout(() => {
        node._vseqFlashTimer = null;
        pushView();
      }, SAVE_FLASH_MS + 40);
      pushView();
      emitToMembers(HUB_EVENTS.CHECKPOINT_SAVE, {
        checkpointId: checkpoint_id,
        checkpoint: persisted,
        index: snapshot.index,
        completedCount: completed,
        snapshotStep: idx,
        total: snapshot.total,
        slotCounts: snapshot.slot_counts,
        timers: persisted.timers || null,
        members: persisted.members || null,
        loader: persisted.loader || null,
        viewer: persisted.viewer || null,
        saver: persisted.saver || null,
      });
    };

    node.onSaveCheckpointClicked = () => {
      if (node._vseqSavePromise) return node._vseqSavePromise;
      const promise = runSaveCheckpoint().finally(() => {
        if (node._vseqSavePromise === promise) node._vseqSavePromise = null;
      });
      node._vseqSavePromise = promise;
      return promise;
    };

    const runRestoreCheckpoint = async () => {
      await waitForCheckpointActions({ restore: false });
      if (isNodeBusy(node)) return false;
      const epochAtStart = node._vseqResumeArm.epoch;

      const ckpt = node._vseqCheckpoint || (await loadHubCheckpoint({ keepIdle: false }));
      if (!ckpt) return failRestoreOrMismatch();

      const matchResult = await resolveCheckpointSequenceState(ckpt);
      // Reset or another explicit action during the reload cancels this arm.
      if (node._vseqDisposed || node._vseqResumeArm.epoch !== epochAtStart) return false;
      if (!matchResult.ok) return failRestoreOrMismatch(matchResult.reason);

      return emitCheckpointResume(ckpt, matchResult.seqState.total || ckpt.total, {
        reloadedFromClear: Boolean(matchResult.reloaded),
      });
    };

    node.onRestoreCheckpointClicked = () => {
      if (node._vseqRestorePromise) return node._vseqRestorePromise;
      const promise = runRestoreCheckpoint().finally(() => {
        if (node._vseqRestorePromise === promise) node._vseqRestorePromise = null;
      });
      node._vseqRestorePromise = promise;
      return promise;
    };

    node.onRescanClicked = async () => {
      if (isNodeBusy(node)) return false;
      clearLoaderPermanentFlagOnRescan(node);
      const seqState = await syncSequenceFromLoader({
        allowPendingReload: false,
        authoritative: true,
      });
      if (!seqState) return false;
      const calibrated = calibrateRescan({
        slotCounts: seqState.slotCounts,
        total: seqState.total,
        index: node._getIndex(),
        completed: node._vseqCompletedCount,
      });
      node._vseqSlotCounts = calibrated.slotCounts;
      node._vseqTotal = calibrated.total;
      node._vseqCompletedCount = calibrated.completed;
      if (node._vseqHold && calibrated.total > 0) {
        node._vseqHoldIndex = queueLogic.clampIndex(node._vseqHoldIndex, calibrated.total, {
          allowZero: false,
        });
        node._setIndex(node._vseqHoldIndex, { allowZero: false });
      } else {
        node._setIndex(calibrated.index, { allowZero: true });
      }
      const ckpt = node._vseqCheckpoint;
      if (ckpt) {
        const confirmed = node._vseqConfirmMemory.isConfirmed(ckpt, seqState);
        const check = queueLogic.validateCheckpointAgainstSequence(ckpt, {
          ...seqState,
          confirmed,
        });
        const notice = checkpointDisplayNotice({
          check,
          plan: planCheckpointRestore(ckpt, seqState),
          checkpoint: ckpt,
          confirmed,
        });
        node._vseqMismatchMessage =
          notice.mismatchMessage || (check.valid || notice.checkpointHint ? "" : MSG_SEQ_MISMATCH);
        node._vseqCheckpointHint = notice.checkpointHint;
      } else {
        node._vseqMismatchMessage = "";
        node._vseqCheckpointHint = "";
      }
      pushView();
      persistQueuerSectionSnapshot({ action: "rescan" });
      return true;
    };

    node.onHoldClicked = () => {
      if (node._vseqHold) releaseHold();
      else enterHold();
    };

    const runQueueAll = async () => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate || node._vseqHold) return;

      if (node._vseqMode === MODE.AUTO_RUNNING) {
        stopTimers();
        node._vseqMode = MODE.STOPPING;
        syncRunSession({ mode: MODE.STOPPING, pendingDispatch: false });
        pushView();
        // Delete only this run's pending prompts, never the whole queue.
        const pendingIds = promptClaims.pendingPromptIds(node._vseqRunId);
        const deleteItem = app?.api?.deleteItem || api?.deleteItem;
        let deletedActive = false;
        for (const promptId of pendingIds) {
          try {
            await deleteItem?.call(app?.api || api, "queue", promptId);
            promptClaims.finish(promptId);
            if (promptId === node._vseqActivePromptId) deletedActive = true;
          } catch (_) {}
        }
        if (!node._vseqPromptInFlight || deletedActive) {
          node._vseqPromptInFlight = false;
          interruptRun("user_stop");
        }
        return;
      }
      if (node._vseqMode === MODE.STOPPING) return;
      if (await adoptRunSession()) return;

      // Queue All clicked right after the flag still resumes the checkpoint.
      await waitForCheckpointActions({ queue: false });
      if (node._vseqDisposed || node._vseqHold || node._vseqMode !== MODE.IDLE) return;
      const epochAtStart = node._vseqResumeArm.epoch;

      let seqState = await syncSequenceFromLoader({ allowPendingReload: false });
      if (!seqState) return;

      const savedCkpt = node._vseqCheckpoint || null;
      // An armed checkpoint resumes directly; no checkpoint or a consumed arm starts fresh.
      const useRestoredCheckpoint = node._vseqResumeArm.isArmedFor(savedCkpt);
      // Checkpoint prompts cleared permanently block Queue All outright,
      // armed or not: the flag error disarms the resume, and a fresh start
      // without the prompts would still generate prompt-less segments
      // against a live checkpoint. Reload the prompts or Reset first.
      if (savedCkpt) {
        const promptBlocked = planCheckpointRestore(savedCkpt, seqState)
          .decisions?.find((decision) =>
            !decision.ok && decision.level === "prompt_cleared");
        if (promptBlocked) {
          failRestoreOrMismatch(promptBlocked.reason);
          return;
        }
      }
      if (useRestoredCheckpoint) {
        // A sequence or prompts cleared after the flag load must be active
        // again before running; pending copies restore like the flag does.
        const plan = planCheckpointRestore(savedCkpt, seqState);
        if (plan.action === "blocked" || plan.reloadNodeUids.length > 0 ||
            plan.promptReloadNodeUids?.length > 0) {
          const resolved = await resolveCheckpointSequenceState(savedCkpt);
          if (!resolved.ok) {
            failRestoreOrMismatch(resolved.reason);
            return;
          }
          seqState = resolved.seqState;
        }
        const check = queueLogic.validateCheckpointAgainstSequence(savedCkpt, {
          ...seqState,
          confirmed: true,
        });
        if (!check.valid) {
          failRestoreOrMismatch(check.reason);
          return;
        }
      } else if (seqState.total <= 0 || seqState.rawTotal <= 0) {
        node._vseqMismatchMessage = MSG_SEQ_MISMATCH;
        node._vseqCheckpointHint = "";
        pushView();
        return;
      }
      // An intervening explicit action cancels this start instead of
      // silently turning an armed resume into a fresh run.
      if (node._vseqResumeArm.epoch !== epochAtStart) {
        pushView();
        return;
      }
      const effectiveTotal = seqState.total;
      const resume = useRestoredCheckpoint
        ? resumeStartIndex(savedCkpt, effectiveTotal)
        : { startIndex: 1, done: false };
      if (resume.done) {
        node._vseqResumeArm.consumeForQueueStart(savedCkpt, effectiveTotal);
        syncArmMirror();
        node._vseqIsFinished = true;
        node._vseqCompletedCount = effectiveTotal;
        node._setIndex(effectiveTotal, { allowZero: false });
        node._vseqMismatchMessage = "";
        node._vseqCheckpointHint = "";
        pushView();
        return;
      }
      const consumed = node._vseqResumeArm.consumeForQueueStart(savedCkpt, effectiveTotal);
      const startIndex = consumed.startIndex;
      const startCompleted = consumed.completed;
      node._vseqTotal = effectiveTotal;
      node._vseqMismatchMessage = "";
      node._vseqCheckpointHint = "";
      node._vseqIsFinished = false;
      node._vseqInterrupted = false;
      node._vseqManualStepped = false;
      node._vseqPromptInFlight = false;
      node._vseqSawExecuting = false;
      node._vseqMode = MODE.AUTO_RUNNING;
      node._vseqRunId = promptClaims.beginRun(generateCompactUid());
      node._vseqActivePromptId = "";
      node._vseqCompletedCount = startCompleted;
      // The arm is one-shot; the checkpoint stays for the next flag click.
      syncArmMirror();
      if (!useRestoredCheckpoint) node._vseqSnapshotMarkerStep = 0;
      node._setIndex(startIndex, { allowZero: false });
      // An armed checkpoint resume runs with the frozen member params, even
      // when Queue All starts it without a fresh flag click.
      if (useRestoredCheckpoint) applyCheckpointMemberParams(node, savedCkpt);
      beginRunSession();
      pushView();
      persistQueuerSectionSnapshot({ action: "queue_start" });
      emitToMembers(HUB_EVENTS.QUEUE_START, {
        nodeId: node.id,
        checkpointId: useRestoredCheckpoint ? savedCkpt.checkpoint_id || "" : "",
        index: startIndex,
        startIndex,
        current: startIndex,
        startStep: startIndex,
        completed: startCompleted,
        completedCount: startCompleted,
        total: effectiveTotal,
        slotCounts: seqState.slotCounts,
        slotIndices: queueLogic.slotIndicesForStep(startIndex, seqState.slotCounts, seqState.lastFrameMode),
        slot_indices: queueLogic.slotIndicesForStep(startIndex, seqState.slotCounts, seqState.lastFrameMode),
        maxTotalLimit: seqState.maxTotalLimit || 0,
        totalCapped: Boolean(seqState.totalCapped),
        files: (seqState.slotFiles?.find((arr) => arr.length > 0) || []).map((item) =>
          typeof item === "string" ? item : item?.path || item?.filename || "",
        ),
        slotFiles: seqState.slotFiles || [],
        resumed: useRestoredCheckpoint,
        isCheckpointResume: useRestoredCheckpoint,
        timers: useRestoredCheckpoint ? savedCkpt.timers || null : null,
        members: useRestoredCheckpoint ? savedCkpt.members || null : null,
        // Fresh runs carry the loaded sequence label too, so preview and
        // actual save agree from the first frame.
        sourceLabels: useRestoredCheckpoint
          ? savedCkpt.source_labels || null
          : Object.fromEntries(
              (seqState.loaderSections || [])
                .filter((entry) => entry?.node_uid && entry?.source_label)
                .map((entry) => [entry.node_uid, entry.source_label]),
            ),
      });
      triggerNextPrompt();
    };

    node.onQueueAllClicked = () => {
      const running =
        node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING;
      // Unsupported slot or mode wiring problem: warn, never queue.
      if (!running && readQueuerWarning(node)) {
        pushView();
        return undefined;
      }
      if (!running && node._vseqQueuePromise) return node._vseqQueuePromise;
      const promise = runQueueAll().finally(() => {
        if (node._vseqQueuePromise === promise) node._vseqQueuePromise = null;
      });
      if (!running) node._vseqQueuePromise = promise;
      return promise;
    };

    const stepManualIndex = (delta) => {
      if (
        node._vseqDisposed ||
        node._vseqRejectedDuplicate ||
        node._vseqPromptInFlight ||
        node._vseqMode === MODE.AUTO_RUNNING ||
        node._vseqMode === MODE.STOPPING ||
        node._vseqTotal <= 0
      ) {
        return;
      }
      const cur = queueLogic.clampIndex(
        node._vseqHold ? node._vseqHoldIndex || node._getIndex() : node._getIndex(),
        node._vseqTotal,
        { allowZero: false },
      );
      const next = queueLogic.clampIndex(cur + delta, node._vseqTotal, { allowZero: false });
      if (next === cur) return;
      node._setIndex(next, { allowZero: false });
      node._vseqManualStepped = true;
      if (node._vseqHold) {
        node._vseqHoldIndex = next;
        pushView();
        persistQueuerSectionSnapshot({ action: "hold_move" });
        emitToMembers(HUB_EVENTS.HOLD_CHANGE, holdPayload("move"));
        return;
      }
      if (node._vseqResumeArm.armed) {
        node._vseqResumeArm.disarm();
        syncArmMirror();
      }
      node._vseqCompletedCount = 0;
      node._vseqIsFinished = false;
      node._vseqInterrupted = false;
      pushView();
      persistQueuerSectionSnapshot({ action: "manual_step" });
    };

    node.onPrevClicked = () => stepManualIndex(-1);
    node.onNextClicked = () => stepManualIndex(1);

    const runReset = async () => {
      await waitForCheckpointActions({ reset: false });
      if (isNodeBusy(node) || node._vseqRejectedDuplicate) return;
      // Restore must settle for Queuer and member Loaders before any deletion.
      const restoreWaits = [
        !node._vseqRestoreSettled && node._vseqCheckpointLoadPromise,
        ...findConnectedLoaderNodes(node)
          .filter((loader) => loader._vseqRestoreSettled === false)
          .map((loader) => loader._vseqRestorePromise),
      ].filter(Boolean);
      if (restoreWaits.length > 0) {
        await Promise.race([
          Promise.allSettled(restoreWaits),
          new Promise((resolve) => setTimeout(resolve, 10000)),
        ]);
      }
      const loadersUnsettled = findConnectedLoaderNodes(node).some(
        (loader) => loader._vseqRestoreSettled === false,
      );
      if (!node._vseqRestoreSettled || loadersUnsettled) {
        notifyResetSnapshot(
          "Restore has not settled yet; Reset deleted nothing. Wait a moment and try again.",
        );
        return;
      }
      ensureQueuerId(node);
      resolveWorkflowIdentity(node, { createIfMissing: true });
      const gate = await ensureDestructiveIdentitySettled(node, { reason: "queuer_reset" });
      if (!gate.ok || node._vseqDisposed) return;
      const checkpointMembers = node._vseqCheckpoint?.members || null;

      // Loader state is read before any clearing so Reset never deletes a kept sequence.
      const loaderCheck = inspectLoaderKeepSnapshotState(node);
      const decision = await decideResetSnapshot(node, loaderCheck);
      if (node._vseqDisposed || !validateDestructiveGate(node, gate)) {
        notifyResetSnapshot("Workflow identity changed; Reset deleted nothing.");
        return;
      }
      console.info(
        `[VideoSequencer] queuer reset decision=${decision.action} reason=reset_${decision.action}`,
      );
      const keepLoaderSequence = decision.keepLoaderSequence;
      const preserveLoaderSection = decision.action !== "delete";
      let snapshotDeleted = false;

      resetToFreshInitialState();
      pushView();
      const workflowUid = await clearQueuerAndDownstreamNodesAndCaches(
        node,
        preserveLoaderSection,
        checkpointMembers,
        { skipSnapshotWrites: decision.deleteSnapshot },
      );
      if (node._vseqDisposed) return;

      if (keepLoaderSequence) {
        purgeWorkflowSnapshotBrowserCache(node, { preserveLoaderCache: true });
        for (const ln of loaderCheck.activeLoaders) {
          const entry = buildLoaderSnapshotEntry(ln, 0, 0);
          await writeSnapshotSectionState(node, HUB_SECTIONS.LOADER, entry.node_uid, entry, ln);
        }
      } else if (decision.deleteSnapshot) {
        purgeWorkflowSnapshotBrowserCache(node, { preserveLoaderCache: false });
        snapshotDeleted = await deleteWorkflowSnapshotFile(node, { force: true });
        if (!snapshotDeleted) {
          notifyResetSnapshot(
            "Reset cleared the state, but the empty snapshot file could not be deleted.",
          );
        }
        // Proven-empty member Loaders may still hold residual scoped uploads,
        // including when an earlier Reset already deleted the snapshot file.
        const cleanupUids = planResetUploadCleanup({
          action: decision.action,
          loaders: loaderCheck.loaderNodes.map((loader, index) => ({
            uid: readNodeUid(loader, "loader"),
            ...(decision.presences?.[index] || {}),
          })),
        });
        if (cleanupUids.length < loaderCheck.loaderNodes.length) {
          // A member Loader without identity deletes nothing and says so.
          notifyUploadCleanupFailure(
            { error: "A member Loader has no identity; its uploaded files were not deleted." },
            "VideoSeq Queuer Reset",
          );
        }
        await Promise.all(cleanupUids.map((loaderUid) => clearLoaderUploadScopeEndpoint({
          workflowUid,
          loaderUid,
          summary: "VideoSeq Queuer Reset",
          reason: "reset_proven_empty",
          gate,
          node,
        })));
      } else {
        // A saved Loader sequence that restore has not hydrated yet keeps its file untouched.
        purgeWorkflowSnapshotBrowserCache(node, { preserveLoaderCache: true });
        notifyResetSnapshot(
          "Snapshot kept: the saved Loader state could not be verified as empty. " +
            "Wait for restore, or Clear the Loader again, then Reset.",
        );
      }
      if (node._vseqDisposed) return;

      // Reset is authoritative like Rescan: counts are re-read from the
      // currently wired Loaders, never preserved from the cleared round.
      await syncSequenceFromLoader({
        allowPendingReload: keepLoaderSequence,
        persistLoader: keepLoaderSequence,
        authoritative: true,
      });
      node._setIndex(0, { allowZero: true });
      pushView();

      emitToMembers(HUB_EVENTS.CHECKPOINT_CLEAR, {
        nodeId: node.id,
        workflowUid,
        resetDownstreamOnly: preserveLoaderSection,
        keptLoaderSequence: keepLoaderSequence,
        snapshotDeleted,
        total: node._vseqTotal,
        slotCounts: [...node._vseqSlotCounts],
      });
    };

    node.onResetClicked = () => {
      if (node._vseqResetPromise) return node._vseqResetPromise;
      // Immediate feedback: the click must visibly land before any await.
      node._vseqResetting = true;
      pushView();
      const promise = runReset().finally(() => {
        node._vseqResetting = false;
        if (node._vseqResetPromise === promise) node._vseqResetPromise = null;
        pushView();
      });
      node._vseqResetPromise = promise;
      return promise;
    };

    node._vseqHandleExecuted = (message = {}) => {
      if (node._vseqDisposed || node._vseqRejectedDuplicate) return;
      const hasOwnActivity = Boolean(
        node._vseqActivePromptId ||
          node._vseqHoldPromptId ||
          node._vseqManualPromptId ||
          node._vseqMode === MODE.AUTO_RUNNING ||
          node._vseqMode === MODE.STOPPING,
      );
      if (!hasOwnActivity) return;
      const totalValue = message.total_counts ?? message.total_images;
      const rawTotal = Array.isArray(totalValue) ? totalValue[0] : totalValue;
      if (Number.isFinite(Number(rawTotal)) && Number(rawTotal) > 0) {
        node._vseqTotal = Math.floor(Number(rawTotal));
      }
      const capValue = message.total ?? message.max_total;
      const rawCap = Array.isArray(capValue) ? capValue[0] : capValue;
      if (Number.isFinite(Number(rawCap))) {
        node._vseqMaxTotalLimit = Math.max(0, Math.floor(Number(rawCap)));
      }
      const rawTruncated = Array.isArray(message.truncated)
        ? message.truncated[0]
        : message.truncated;
      if (typeof rawTruncated === "boolean") node._vseqBackendTruncated = rawTruncated;
      const rawSlotCounts = Array.isArray(message.slot_counts)
        ? message.slot_counts[0]
        : message.slot_counts;
      if (Array.isArray(rawSlotCounts) && rawSlotCounts.length > 0) {
        node._vseqSlotCounts = [0, 1].map((i) =>
          Math.max(0, Math.floor(Number(rawSlotCounts[i]) || 0)),
        );
      }
      const rawRefCount = Array.isArray(message.ref_count)
        ? message.ref_count[0] : message.ref_count;
      if (Number.isFinite(Number(rawRefCount))) {
        node._vseqRefCount = Math.max(0, Math.floor(Number(rawRefCount)));
      }
      const rawPath = Array.isArray(message.image_path)
        ? message.image_path[0]
        : message.image_path;
      if (typeof rawPath === "string" && rawPath) {
        node._currentFilename = rawPath.split(/[/\\]/).pop() || "";
      }

      if (node._vseqHold) {
        pushView();
        return;
      }
      if (node._vseqMode === MODE.STOPPING && !node._vseqPromptInFlight) {
        interruptRun("stopped_after_step");
        return;
      }
      pushView();
    };

    const onBeforeUnload = () => {
      node._vseqPageUnloading = true;
      captureTransientAndSavedView();
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", onBeforeUnload);
      window.addEventListener("pagehide", onBeforeUnload);
    }

    const eventBus = getEventBus();
    if (eventBus?.addEventListener) {
      const bufferExecEvent = (type, promptId) => {
        if (!promptId) return;
        node._vseqRecentExecEvents.push({ type, promptId, at: Date.now() });
        node._vseqRecentExecEvents = node._vseqRecentExecEvents
          .filter((evt) => Date.now() - evt.at < 30000)
          .slice(-32);
      };

      const detectManualPrompt = async (promptId) => {
        if (!promptId || promptClaims.claimOf(promptId)) return;
        if (node._vseqMode === MODE.AUTO_RUNNING || node._vseqMode === MODE.STOPPING) return;
        const entry = await lookupPromptEntry(promptId);
        if (!entry || node._vseqDisposed) return;
        const entryWorkflowUid = promptWorkflowUid(entry);
        if (entryWorkflowUid && entryWorkflowUid !== readWorkflowUid(node.graph)) return;
        if (!promptContainsNode(entry, node.id, "VideoSeqQueuer")) return;
        const promptIndex = Number(promptNodeInput(entry, node.id, "index"));
        const kind = node._vseqHold ? "hold" : "manual";
        const heldIndex = node._vseqHoldIndex || node._getIndex();
        if (kind === "hold" && Number.isFinite(promptIndex) && promptIndex !== heldIndex) {
          return;
        }
        const members = computeMembers(node.graph, node);
        const runId = promptClaims.beginRun(generateCompactUid());
        registerPromptClaim(promptId, runId, {
          workflowUid: readWorkflowUid(node.graph),
          sourceNodeUid: readNodeUid(node, "queuer"),
          memberNodeUids: [...members.memberNodeUids],
          index: Number.isFinite(promptIndex) ? promptIndex : node._getIndex(),
          state: "running",
        });
        if (kind === "hold") node._vseqHoldPromptId = promptId;
        else node._vseqManualPromptId = promptId;
        if (kind === "hold") {
          emitToMembers(
            HUB_EVENTS.HOLD_RERUN,
            holdPayload("rerun", { phase: "started", promptId }),
            { promptId },
          );
        }
        emitPromptClaimed(promptId, "started", {
          kind,
          hold: kind === "hold",
          holdRerun: kind === "hold",
          isRepeatRun: kind === "hold",
          startedAt: Date.now(),
        });
        replayBufferedExecEvents(promptId);
      };

      const onExecutedEvt = (e) => {
        if (!node.graph || node._vseqDisposed || node._vseqRejectedDuplicate) return;
        const d = e?.detail || {};
        const promptId = promptIdFromEvent(e);
        if (promptId && !promptClaims.claimOf(promptId)) return;
        if (String(d.node) === String(node.id) && d.output) {
          node._vseqHandleExecuted(d.output);
        }
      };

      const onExecutionStartEvt = (e) => {
        if (!node.graph || node._vseqDisposed || node._vseqRejectedDuplicate) return;
        const promptId = promptIdFromEvent(e);
        if (!promptId) return;
        bufferExecEvent("execution_start", promptId);
        queuerRunSessions.noteStarted(promptId);
        if (node._vseqMode === MODE.IDLE && queuerRunSessions.getByPrompt(promptId)) {
          adoptRunSession();
          return;
        }
        if (promptClaims.claimOf(promptId)) {
          handleClaimedExecEvent("execution_start", promptId);
        } else {
          detectManualPrompt(promptId);
        }
      };

      const onExecutingEvt = (e) => {
        if (!node.graph || node._vseqDisposed || node._vseqRejectedDuplicate) return;
        const promptId = promptIdFromEvent(e);
        if (!promptId || promptId !== node._vseqActivePromptId) return;
        if ((e?.detail?.node ?? null) != null) node._vseqSawExecuting = true;
        else if (node._vseqSawExecuting && node._vseqPromptInFlight) {
          commitCurrentStepDone(promptId);
        }
      };

      const onTerminalEvt = (type) => (e) => {
        if (!node.graph || node._vseqDisposed || node._vseqRejectedDuplicate) return;
        const promptId = promptIdFromEvent(e);
        if (!promptId) return;
        bufferExecEvent(type, promptId);
        queuerRunSessions.noteTerminal(promptId, type);
        if (node._vseqMode === MODE.IDLE && queuerRunSessions.getByPrompt(promptId)) {
          // Completion after switching back, before adoption ran: adopt and
          // commit the buffered outcome instead of dropping it as idle.
          adoptRunSession();
          return;
        }
        if (promptClaims.claimOf(promptId)) handleClaimedExecEvent(type, promptId);
      };

      const onSeqChangedEvt = (e) => {
        if (!node.graph || node._vseqDisposed || node._vseqRejectedDuplicate) return;
        const detail = unwrapEnvelope(e, node);
        if (!detail) return;
        setTimeout(() => {
          if (!node._vseqDisposed) {
            syncSequenceFromLoader({
              allowPendingReload: false,
              persistLoader: true,
              eventDetail: detail,
              authoritative: true,
            });
          }
        }, 0);
      };

      const listeners = [
        ["executed", onExecutedEvt],
        ["execution_start", onExecutionStartEvt],
        ["executing", onExecutingEvt],
        ["execution_success", onTerminalEvt("execution_success")],
        ["execution_error", onTerminalEvt("execution_error")],
        ["execution_interrupted", onTerminalEvt("execution_interrupted")],
        [HUB_EVENTS.SEQUENCE_CHANGED, onSeqChangedEvt],
      ];
      for (const [evt, fn] of listeners) eventBus.addEventListener(evt, fn);
      node._vseqCleanupListeners = () => {
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
          window.removeEventListener("beforeunload", onBeforeUnload);
          window.removeEventListener("pagehide", onBeforeUnload);
        }
        for (const [evt, fn] of listeners) eventBus.removeEventListener(evt, fn);
      };
    }

    pushView();
    loadHubCheckpoint({ keepIdle: true }).then(async () => {
      await adoptRunSession();
      syncSequenceFromLoader({ allowPendingReload: false, persistLoader: true });
    });
    return ret;
  };

  nodeType.prototype.onConfigure = function (info) {
    markGraphSwitching(this.graph, 2500);
    // Legacy positional values remap before the host assigns them.
    migrateQueuerWidgetValues(info);
    const ret = origConfigure ? origConfigure.apply(this, arguments) : undefined;
    migrateLegacyInterface(this, "VideoSeqQueuer", info);
    if (this._vseqQueuerLogicInitialized && !this._vseqDisposed) {
      if (findOtherQueuerInGraph(this)) {
        this._vseqRejectedDuplicate = true;
        notifySingleQueuerBlocked();
        this._pushView?.();
        setTimeout(() => {
          try {
            this.graph?.remove?.(this);
          } catch (_) {}
        }, 0);
        return ret;
      }
      ensureQueuerId(this);
      scheduleGraphIdentityReconcile(this);
      applyQueuerSlotLabels(this);
      this._vseqSyncUniformDependents?.();
      this._vseqAdoptRunSession?.();
      for (const delayMs of [350, 1200]) {
        setTimeout(() => {
          if (!this._vseqDisposed) this._vseqAdoptRunSession?.();
        }, delayMs);
      }
      // Configure restores identity and bound path, so it supersedes the created load.
      this._vseqLoadHubCheckpoint?.({ keepIdle: true, force: true }).then(() => {
        syncSequenceAfterConfigure(this);
      });
    }
    return ret;
  };

  // Mixed slots accept any link; an unsupported source warns in the
  // dombox and disables Queue all instead of refusing the connection.
  // Connection changes only call node-owned handlers, never closure names from onNodeCreated.
  nodeType.prototype.onConnectionsChange = function (type, slotIndex, connected, linkInfo, ioInfo) {
    const ret = origConnectionsChange
      ? origConnectionsChange.apply(this, arguments)
      : undefined;
    if (
      !this._vseqQueuerLogicInitialized ||
      this._vseqDisposed ||
      this._vseqRejectedDuplicate
    ) {
      return ret;
    }
    applyQueuerSlotLabels(this);
    // Kinds and the unsupported warning follow the wiring immediately;
    // counts resync debounced below.
    if (!isGraphConfiguring(this)) this._pushView?.();
    if (this._vseqConnectionSyncTimer) clearTimeout(this._vseqConnectionSyncTimer);
    this._vseqConnectionSyncTimer = setTimeout(() => {
      this._vseqConnectionSyncTimer = null;
      if (!this._vseqDisposed && typeof this._vseqSyncSequence === "function") {
        this._vseqSyncSequence({ allowPendingReload: false, persistLoader: true });
      }
    }, 50);
    return ret;
  };

  nodeType.prototype.onExecuted = function (message) {
    const ret = origExecuted ? origExecuted.apply(this, arguments) : undefined;
    if (
      !this._vseqDisposed &&
      !this._vseqRejectedDuplicate &&
      typeof this._vseqHandleExecuted === "function"
    ) {
      this._vseqHandleExecuted(message);
    }
    return ret;
  };

  nodeType.prototype.onRemoved = function () {
    const wasRejectedDuplicate = Boolean(this._vseqRejectedDuplicate);
    const activeGraph = this.graph || null;
    const isSwitchingWorkflow = Boolean(
      this._vseqPageUnloading ||
        activeGraph?._vseqSwitchingWorkflow ||
        activeGraph?._vseqLoadingWorkflow ||
        (activeGraph && Array.isArray(activeGraph._nodes) && activeGraph._nodes.length === 0),
    );

    // A live run survives removal in the session registry; the recreated
    // Queuer adopts it on return. A step timer pending at removal becomes
    // a parked dispatch in the session.
    if (
      (this._vseqMode === MODE.AUTO_RUNNING || this._vseqMode === MODE.STOPPING) &&
      typeof this._vseqSyncRunSessionOnRemove === "function"
    ) {
      this._vseqSyncRunSessionOnRemove();
    }
    this._vseqDisposed = true;
    if (this._vseqParkedDispatchTimer) {
      clearInterval(this._vseqParkedDispatchTimer);
      this._vseqParkedDispatchTimer = null;
    }
    if (this._vseqStepTimer) {
      clearTimeout(this._vseqStepTimer);
      this._vseqStepTimer = null;
    }
    if (this._vseqFlashTimer) {
      clearTimeout(this._vseqFlashTimer);
      this._vseqFlashTimer = null;
    }
    if (this._vseqConnectionSyncTimer) {
      clearTimeout(this._vseqConnectionSyncTimer);
      this._vseqConnectionSyncTimer = null;
    }
    this._vseqCleanupListeners?.();
    this._vseqCleanupListeners = null;
    this._vseqUIDOMBox?.destroy?.();

    if (!wasRejectedDuplicate && !isSwitchingWorkflow) {
      // Removal after Save As must fork first; unverified identity deletes nothing.
      const removedNode = this;
      void ensureDestructiveIdentitySettled(removedNode, {
        reason: "queuer_removed",
        allowDisposed: true,
      }).then((gate) => {
        if (gate.ok) return deleteWorkflowSnapshotFile(removedNode);
        return false;
      });
    }

    if (origRemoved) origRemoved.apply(this, arguments);
  };
}

function syncSequenceAfterConfigure(node) {
  setTimeout(() => {
    if (
      !node._vseqDisposed &&
      !node._vseqRejectedDuplicate &&
      typeof node._pushView === "function"
    ) {
      node._vseqSyncUniformDependents?.();
      node._vseqSyncSequence?.({ allowPendingReload: false, persistLoader: false });
      node._pushView();
    }
  }, 80);
}

export const registerQueuer = registerQueuerLogic;
