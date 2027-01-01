// © 2027 Herman Kwan | Released under the MIT License
// web/vidseq_init.js
// Frontend extension entry point for ComfyUI-VideoSequencer.
// @layer entry
// @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments

import { app } from '/scripts/app.js';
import { registerLoaderLogic } from './js/nodes/loader_logic.js';
import { registerQueuerLogic } from './js/nodes/queuer_logic.js';
import { registerViewerLogic } from './js/nodes/viewer_logic.js';
import { registerTimerLogic } from './js/nodes/timer_logic.js';
import { registerSaverLogic } from './js/nodes/saver_logic.js';

// --- Registration Helpers ---

// One node failing to register must not block the remaining node types.
function safeRegister(registerFn, nodeType, nodeData, key) {
  if (typeof registerFn !== 'function' || !nodeType?.prototype) return false;
  const guardKey = `_vseqRegistered_${key}`;
  if (nodeType.prototype[guardKey]) return true;
  try {
    registerFn(nodeType, nodeData);
  } catch (err) {
    console.error(
      `[VideoSequencer] ${key} node registration failed; other nodes stay available.`,
      err,
    );
    return false;
  }
  nodeType.prototype[guardKey] = true;
  return true;
}

// --- Extension Registration ---

app.registerExtension({
  name: 'Comfy.VideoSeq.Init',
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (!nodeType || !nodeData?.name) return;

    switch (nodeData.name) {
      case 'VideoSeqLoader':
        safeRegister(registerLoaderLogic, nodeType, nodeData, 'loader');
        break;
      case 'VideoSeqQueuer':
        safeRegister(registerQueuerLogic, nodeType, nodeData, 'queuer');
        break;
      case 'VideoSeqViewer':
        safeRegister(registerViewerLogic, nodeType, nodeData, 'viewer');
        break;
      case 'VideoSeqTimer':
        safeRegister(registerTimerLogic, nodeType, nodeData, 'timer');
        break;
      case 'VideoSeqSaver':
        safeRegister(registerSaverLogic, nodeType, nodeData, 'saver');
        break;
      default:
        break;
    }
  },
});