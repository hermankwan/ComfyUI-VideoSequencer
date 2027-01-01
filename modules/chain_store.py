# © 2027 Herman Kwan | Released under the MIT License
# modules/chain_store.py
# Chain backfill: last frame of a saved segment becomes next first frame.
# @layer backend
# @version v0.1.0.20261230.1 | @date 2026-12-30 | Release cleanup: generic/minimax presets, behaviour comments
from __future__ import annotations
import os, re
def _safe(uid): return re.sub(r'[^A-Za-z0-9_-]','_',str(uid or 'default'))[:64] or 'default'
def _chain_dir(workflow_uid, base=None):
    if base is None:
        try:
            import folder_paths; base=folder_paths.get_input_directory()
        except Exception: base=os.path.join(os.getcwd(),'input')
    return os.path.join(base,'vseq','chain',_safe(workflow_uid))
def chain_last_frame_path(workflow_uid, base=None, step=0):
    """Per-step file when step>0 so Hold/resume reread the right segment;
    falls back to the legacy single last.png when no per-step file exists."""
    folder=_chain_dir(workflow_uid,base)
    if step and int(step)>0:
        per_step=os.path.join(folder,f'last_{int(step)}.png')
        if os.path.isfile(per_step): return per_step
        legacy=os.path.join(folder,'last.png')
        return legacy if os.path.isfile(legacy) else per_step
    return os.path.join(folder,'last.png')
def workflow_uid_from(extra):
    try: return str(extra['workflow']['extra']['vseq_workflow_uid'])
    except Exception: return ''
def write_chain_last_frame(images, workflow_uid, base=None, step=0):
    import numpy as np
    from PIL import Image
    t=images[-1] if getattr(images,'ndim',0)==4 else images
    arr=(t.detach().cpu().numpy()*255).clip(0,255).astype('uint8')
    folder=_chain_dir(workflow_uid,base); os.makedirs(folder,exist_ok=True)
    path=os.path.join(folder,'last.png')
    Image.fromarray(arr).save(path)
    if step and int(step)>0:
        Image.fromarray(arr).save(os.path.join(folder,f'last_{int(step)}.png'))
    return path
