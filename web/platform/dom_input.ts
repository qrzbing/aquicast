// Browser DOM input bridge: delegated per-window pointer/touch/wheel with object-fit:contain
// coordinate mapping, Pointer Lock relative mouse capture, keyboard + fullscreen lock + Niri
// Alt+[/] and Alt+Wheel navigation, touch modifier bar (XKB bitmask), hidden textarea IME
// composition, file drag-and-drop, and bidirectional text/image clipboard.

import { buildModMasks, codeToEvdev, computeContainRect, mapPointerButton, normalizeWheel } from '../core/input_map.ts';
import { getFocusedWinId, getTile, type LayoutState } from '../core/layout.ts';
import {
  buildDropHeaders, formatBytes, MAX_CLIP_IMAGE_BYTES, MAX_CLIPBOARD_BYTES,
  pickImageMime, randomHex16, validateDropFiles,
  type ClipboardImgMsg, type ClipboardMsg, type ControlMessage, type PointerOp,
} from '../core/proto.ts';

const downSet = new Set<number>(), navSwallowed = new Set<string>(), MODS = [1, 4, 8, 64], BTN_MASK = [1, 4, 2, 8, 16];
const lockedBtns = new Set<number>(), lockDenied = new Set<number>(), lockFails = new Map<number, number>();
const LOCK_COOLDOWN_MS = 2000, enc = new TextEncoder();
const IGNORE_INPUT = /^(insertFromComposition|insertCompositionText|deleteCompositionText|insertFromPaste|insertFromDrop|deleteByCut|history)/;
export const D = document, W = window, nav = navigator, noop = () => {};
export const on = (el: EventTarget, ev: string, fn: (e: any) => void, opt?: AddEventListenerOptions) => el.addEventListener(ev, fn, opt);
export const tog = (el: Element, c: string, v?: boolean) => el.classList.toggle(c, v);
export const pd = (e: Event) => e.preventDefault();
export const tx = (el: Node, s: string) => { el.textContent = s; };
export const cap = (el: Element, id: number) => { try { el.setPointerCapture(id); } catch {} };
export const mk = <K extends keyof HTMLElementTagNameMap>(t: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = D.createElement(t);
  if (cls) e.className = cls;
  if (text != null) tx(e, text);
  return e;
};
export const btn = (p: Element, lb: string, fn: () => void): HTMLButtonElement => {
  const b = mk('button', '', lb); b.onclick = fn; p.append(b); return b;
};
const cl = (v: number, m: number) => (v < 0 ? 0 : v > m ? m : v), ets = (e: Event) => e.timeStamp | 0, sp = (s: string) => s.split(' ');
const utf8Len = (s: string) => (s ? enc.encode(s).length : 0);
const isCv = (t: any): t is HTMLCanvasElement => t?.tagName === 'CANVAS';
const cvElId = (t: EventTarget | null) => (isCv(t) ? (t.parentElement as any)?._id || 0 : 0);

export interface RemoteClipImg { seq: number; mime: string; size: number; }
export interface TransferHooks {
  getToken: () => string;
  isConnected: () => boolean;
  hasFeature: (name: string) => boolean;
  onNotify: (msg: string, kind?: '' | 'ok' | 'er', ms?: number) => void;
  onClipState?: (img: RemoteClipImg | null) => void;
  modalEl?: HTMLElement | null;
  onModalChange?: (open: boolean) => void;
}

let _send: (m: ControlMessage) => void, _lay: LayoutState, _foc: (id: number) => void = noop;
let _isBlocked: () => boolean = () => false, _onLock: () => void = noop;
let imeEl: HTMLTextAreaElement, barEl: HTMLElement;
let vMod = 0, comp = false, compWinId: number | null = null, copying = false, lastTouch = false, cSeq = 0, lastClip = '';
let lockedWinId = 0, pendingLockWinId = 0, swallowLockPid: number | null = null, swallowLockBtn = -1;
let lockFallback = false, sawFallbackErr = false, noUnadj = false, ignoreErrs = 0, lastUnlockAt = 0;
let _h: TransferHooks | null = null, modalBoundEl: HTMLElement | null = null, modalKind = 0;
let lastClipImg: RemoteClipImg | null = null, activeObjUrl = '';
let dropCol: HTMLElement | null = null, dropHint = false, dropBusy = false, dropAc: AbortController | null = null;

const clrSw = () => { swallowLockPid = null; swallowLockBtn = -1; };
const tokOf = () => (_h?.isConnected() ? _h.getToken() : '');
const hasFeat = (f: string) => !!tokOf() && !!_h?.hasFeature(f);
const modEl = () => _h?.modalEl;
const arr = <T>(v: Iterable<T> | ArrayLike<T> | null | undefined): T[] => (v ? [...(v as any)] : []);
const PNG = 'image/png', CIP = 'image-clipboard', CI_LBL = 'Clipboard image';
const isImgMime = (s?: string) => /^image\//i.test(s || '');
const isFileOk = (f: any): f is File => !!(f && f.name && f.size >= 0);
const note = (m: string, k: '' | 'ok' | 'er' = '', ms = 2500) => _h?.onNotify(m, k, ms);
const err = (e: unknown, fb = '') => note(typeof e === 'string' ? e : fb, 'er', 3500), ok = (m: string) => note(m, 'ok');
const authHdr = (t: string, x?: Record<string, string>) => ({ Authorization: 'Bearer ' + t, ...x });
const setEff = (e: DragEvent, v: DataTransfer['dropEffect']) => { try { if (e.dataTransfer) e.dataTransfer.dropEffect = v; } catch {} };
const mimeToExt = (m: string) => {
  const e = (m.split('/')[1] || '').split(/[+;]/)[0].toLowerCase();
  return e === 'jpeg' ? 'jpg' : /^[a-z0-9]{2,5}$/.test(e) ? e : 'png';
};
export const isModalOpen = (): boolean => !!(modEl() && !modEl()!.hidden);
export const getRemoteClipImg = (): RemoteClipImg | null => lastClipImg;
export const closeModal = (restoreIme = true): void => {
  modalKind = 0;
  if (activeObjUrl) { try { URL.revokeObjectURL(activeObjUrl); } catch {} activeObjUrl = ''; }
  const m = modEl();
  if (m && !m.hidden) {
    m.hidden = true; tx(m, ''); _h?.onModalChange?.(false);
    if (restoreIme) focusIme();
  }
};
const setDropCol = (col: HTMLElement | null) => {
  if (col === dropCol) return;
  if (dropCol) tog(dropCol, 'drop', false);
  dropCol = col;
  if (dropCol) {
    tog(dropCol, 'drop', true);
    if (!dropBusy) dropHint = true, note('Drop files to send', '', 0);
  } else if (dropHint) {
    dropHint = false;
    if (!dropBusy) note('', '', 0);
  }
};
export const clearDropState = (abort = true): void => {
  if (abort) {
    dropAc?.abort(); dropAc = null;
    if (dropBusy) dropBusy = false, note('', '', 0);
  }
  setDropCol(null);
};
export function initTransfer(h: TransferHooks): void {
  closeModal(false); clearDropState();
  _h = h; lastClipImg = null;
  const m = h.modalEl;
  if (m && modalBoundEl !== m) {
    modalBoundEl = m;
    on(m, 'click', (e: MouseEvent) => { if (e.target === modEl()) closeModal(); });
  }
}

const fId = () => getFocusedWinId(_lay);
const syncMods = (z?: boolean) => { if (z) vMod = 0; MODS.forEach((m, i) => tog(barEl.children[i], 'on', !!(vMod & m))); };
const sendKey = (winId: number, code: number, down: boolean, mods = 0, locked = -1, ts = 0) =>
  _send({ t: 'key', winId, code, down, mods, locked, ts });
const sendIme = (commit = '', preedit = '', delBefore = 0, targetWinId: number | null = fId()) => {
  if (targetWinId == null || !_send) return;
  let cursor = utf8Len(preedit);
  if (preedit && imeEl && imeEl.value === preedit && typeof imeEl.selectionStart === 'number') {
    cursor = cl(utf8Len(preedit.slice(0, cl(imeEl.selectionStart, preedit.length))), cursor);
  }
  _send({ t: 'ime', winId: targetWinId, commit, preedit, cursor, delBefore, delAfter: 0 });
};
const endComp = (commit = '', targetWinId: number | null = compWinId ?? fId()) => {
  comp = false;
  compWinId = null;
  sendIme(commit, '', 0, targetWinId);
};
const sendClip = (text?: string | null) => text && new Blob([text]).size <= MAX_CLIPBOARD_BYTES && _send({ t: 'clipboard', text, seq: ++cSeq });
const placeIme = (x: number, y: number) => {
  if (!imeEl?.style) return;
  const iw = W.innerWidth, ih = W.innerHeight;
  const x0 = Number.isFinite(x) ? x : 0, y0 = Number.isFinite(y) ? y : 0;
  imeEl.style.left = Math.round(iw > 0 ? cl(x0, iw - 1) : Math.max(0, x0)) + 'px';
  imeEl.style.top = Math.round(ih > 0 ? cl(y0, ih - 1) : Math.max(0, y0)) + 'px';
};
const clampIme = () => {
  if (!imeEl?.style) return;
  placeIme(parseFloat(imeEl.style.left) || 0, parseFloat(imeEl.style.top) || 0);
};
export const isTouchInput = (): boolean => lastTouch;
export const focusIme = (force = false): void => {
  if (!imeEl || _isBlocked() || lockedWinId > 0 || pendingLockWinId > 0 || D.hidden || fId() == null) return;
  if (!force && lastTouch) return;
  clampIme();
  try { imeEl.focus?.({ preventScroll: true }); } catch {}
};
export const blurIme = (targetWinId?: number | null): void => {
  const wid = compWinId ?? (typeof targetWinId === 'number' ? targetWinId : fId());
  imeEl?.blur?.();
  if (comp) endComp('', wid);
  if (imeEl) imeEl.value = '';
};

const onLockFail = (winId: number, unsupported = false) => {
  lockFallback = false; clrSw();
  if (winId > 0 && lockedWinId !== winId && pendingLockWinId === winId) {
    pendingLockWinId = 0;
    if (unsupported) {
      lockDenied.add(winId);
    } else if (!(lastUnlockAt > 0 && Date.now() - lastUnlockAt < LOCK_COOLDOWN_MS)) {
      const n = (lockFails.get(winId) || 0) + 1;
      lockFails.set(winId, n);
      if (n >= 2) lockDenied.add(winId);
    }
  }
  _onLock();
  focusIme();
};

const reqLock = (cv: HTMLCanvasElement, winId: number) => {
  blurIme();
  if (!cv?.requestPointerLock) { pendingLockWinId = winId; onLockFail(winId, true); return; }
  pendingLockWinId = winId;
  const plain = () => {
    lockFallback = false;
    if (lockedWinId === winId) return;
    pendingLockWinId = winId;
    try {
      const p2: any = cv.requestPointerLock();
      if (p2?.catch) p2.catch(() => onLockFail(winId));
    } catch { onLockFail(winId); }
  };
  if (noUnadj) { plain(); return; }
  const fallback = (err?: any) => {
    if (lockedWinId === winId) return;
    if (err?.name === 'SecurityError' || err?.name === 'WrongDocumentError') { onLockFail(winId); return; }
    if (err?.name === 'NotSupportedError') noUnadj = true;
    if (!sawFallbackErr) ignoreErrs++;
    plain();
  };
  try {
    lockFallback = true;
    sawFallbackErr = false;
    const p: any = (cv as any).requestPointerLock({ unadjustedMovement: true });
    if (p?.catch) p.catch(fallback);
    else lockFallback = false;
  } catch (e) { fallback(e); }
};

export const getLockedWinId = (): number => lockedWinId;
export const isPointerLockDenied = (winId: number): boolean => lockDenied.has(winId);

export const requestWinPointerLock = (cv: HTMLCanvasElement, winId: number): void => {
  lockDenied.delete(winId);
  lockFails.delete(winId);
  reqLock(cv, winId);
};

export const exitPointerLock = (): void => {
  if (D.pointerLockElement) { try { D.exitPointerLock?.(); } catch {} }
};

export const clearPointerLockState = (): void => {
  lockedWinId = pendingLockWinId = ignoreErrs = lastUnlockAt = 0;
  clrSw();
  lockFallback = sawFallbackErr = false;
  lockedBtns.clear();
  lockDenied.clear();
  lockFails.clear();
};

export function syncPointerLock(lay: LayoutState): void {
  if (lockedWinId > 0) {
    const f = lay._wins.get(lockedWinId);
    if (!f || !f.ptrLocked || f.streamId <= 0 || _isBlocked() || getFocusedWinId(lay) !== lockedWinId) {
      exitPointerLock();
    }
  }
  lockDenied.forEach((id) => { if (!lay._wins.get(id)?.ptrLocked) lockDenied.delete(id); });
  lockFails.forEach((_, id) => { if (!lay._wins.get(id)?.ptrLocked) lockFails.delete(id); });
}

export function initInput(
  send: (m: ControlMessage) => void, lay: LayoutState, foc: (id: number) => void,
  isBlocked: () => boolean, onNav: (delta: number) => boolean | void, onScroll: (delta: number) => boolean | void,
  wsEl: HTMLElement, ime: HTMLTextAreaElement, bar: HTMLElement, onLock: () => void = noop,
  onSwitchWs?: (ws: number) => void, onMoveWs?: (ws: number) => void,
): void {
  _send = send; _lay = lay; _foc = foc; _isBlocked = isBlocked; _onLock = onLock; imeEl = ime; barEl = bar;
  comp = copying = false; compWinId = null;
  downSet.clear(); navSwallowed.clear();
  if (imeEl) imeEl.value = '';
  lastTouch = !!W.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches;
  on(D, 'pointerdown', (e: PointerEvent) => { lastTouch = e.pointerType === 'touch'; }, { capture: true });
  on(bar, 'mousedown', pd);
  on(W, 'resize', clampIme);

  const cvId = (e: Event) => cvElId(e.target);
  const loc = (e: MouseEvent, id: number, cv = e.target as HTMLCanvasElement) => {
    const t = getTile(lay, id), r = cv.getBoundingClientRect();
    const lw = t?.lw || r.width || 1, lh = t?.lh || r.height || 1;
    const sw = (cv as any)._p ? cv.width : (t?.w || lw);
    const sh = (cv as any)._p ? cv.height : (t?.h || lh);
    const c = computeContainRect(r.width, r.height, sw, sh);
    const cw = c.w || 1, ch = c.h || 1;
    return {
      x: cl((e.clientX - r.left - c.x) / cw * lw, lw),
      y: cl((e.clientY - r.top - c.y) / ch * lh, lh),
    };
  };

  on(D, 'pointerlockchange', () => {
    const nextId = cvElId(D.pointerLockElement);
    pendingLockWinId = 0;
    lockFallback = false;
    if (nextId > 0) ignoreErrs = 0;
    if (nextId === lockedWinId) { _onLock(); return; }
    const prevId = lockedWinId;
    if (prevId > 0) {
      lastUnlockAt = Date.now();
      lockedBtns.forEach((btn) => send({ t: 'pointer', winId: prevId, op: 'up', btn, src: 'mouse', ts: 0 }));
      lockedBtns.clear();
      releaseAllKeys();
      send({ t: 'win_ctrl', winId: prevId, op: 'ptr_lock', ptrLocked: false });
    }
    lockedWinId = nextId;
    if (nextId > 0) {
      blurIme();
      lockDenied.delete(nextId);
      lockFails.delete(nextId);
      send({ t: 'win_ctrl', winId: nextId, op: 'ptr_lock', ptrLocked: true });
    }
    _onLock();
    if (prevId > 0 && !nextId) focusIme();
  });

  on(D, 'pointerlockerror', () => {
    if (lockFallback) { sawFallbackErr = true; return; }
    if (ignoreErrs > 0) { ignoreErrs--; return; }
    onLockFail(pendingLockWinId);
  });

  const syncLockedBtns = (winId: number, buttons: number, pid: number, ts: number) => {
    if (swallowLockPid === pid && swallowLockBtn >= 0 && !(buttons & BTN_MASK[swallowLockBtn])) clrSw();
    for (let i = 0; i < 5; i++) {
      if (swallowLockPid === pid && i === swallowLockBtn) continue;
      const b = mapPointerButton(i), dn = !!(buttons & BTN_MASK[i]);
      if (b && dn !== lockedBtns.has(b)) {
        dn ? lockedBtns.add(b) : lockedBtns.delete(b);
        send({ t: 'pointer', winId, op: dn ? 'down' : 'up', btn: b, src: 'mouse', ts });
      }
    }
  };

  const ptr = (e: PointerEvent) => {
    const id = cvId(e);
    if (!id) return;
    const k = e.type.slice(7), pt = e.pointerType, touch = pt === 'touch', pid = e.pointerId;
    const op: PointerOp = k === 'cancel' ? 'up' : k === 'out' ? 'leave' : (k as PointerOp), lv = op === 'leave';
    if (op === 'down') lastTouch = touch;
    const curLock = lockedWinId;
    if (curLock > 0 && !touch) {
      if (lv) return;
      if (k === 'cancel') { if (swallowLockPid === pid) clrSw(); return; }
      if (op === 'down') clrSw();
      if (swallowLockPid === pid && op === 'up' && (swallowLockBtn < 0 || e.button === swallowLockBtn)) {
        clrSw();
        if (typeof e.buttons === 'number') syncLockedBtns(curLock, e.buttons, pid, ets(e));
        return;
      }
      if (op === 'move') {
        const dx = e.movementX || 0, dy = e.movementY || 0;
        if (dx || dy) send({ t: 'pointer', winId: curLock, op: 'rel', dx, dy, src: 'mouse', ts: ets(e) });
        if (typeof e.buttons === 'number') syncLockedBtns(curLock, e.buttons, pid, ets(e));
        return;
      }
      if (op === 'down' || op === 'up') {
        pd(e);
        const b = mapPointerButton(e.button);
        if (b) {
          const dn = op === 'down';
          if (dn !== lockedBtns.has(b)) {
            dn ? lockedBtns.add(b) : lockedBtns.delete(b);
            send({ t: 'pointer', winId: curLock, op, btn: b, src: 'mouse', ts: ets(e) });
          }
        }
        if (op === 'up' && typeof e.buttons === 'number') syncLockedBtns(curLock, e.buttons, pid, ets(e));
        return;
      }
    }
    if (!curLock) {
      if (swallowLockPid === pid) {
        if (op === 'up' || k === 'cancel') { clrSw(); return; }
        if (op === 'move') return;
        if (op === 'down') clrSw();
      }
      if (op === 'down' && !touch && !isBlocked()) {
        const frame = lay._wins.get(id);
        if (frame?.ptrLocked && frame.streamId > 0 && !lockDenied.has(id) && typeof (e.target as HTMLCanvasElement).requestPointerLock === 'function') {
          pd(e); pendingLockWinId = id; blurIme(); (D.activeElement as HTMLElement | null)?.blur?.(); foc(id);
          swallowLockPid = pid;
          swallowLockBtn = e.button;
          reqLock(e.target as HTMLCanvasElement, id);
          return;
        }
      }
    }
    if (op === 'down') {
      pd(e);
      if (!touch && !isBlocked() && !lockedWinId && !pendingLockWinId) {
        if (comp) blurIme();
        placeIme(e.clientX, e.clientY);
        foc(id); cap(e.target as Element, pid);
        focusIme(true);
      } else {
        (D.activeElement as HTMLElement | null)?.blur?.(); foc(id); cap(e.target as Element, pid);
      }
    }
    if (lv && touch) return;
    const m: any = { t: 'pointer', winId: id, op: touch ? 'touch_' + op : op, src: touch || pt === 'ray' ? pt : 'mouse', ts: ets(e) };
    if (!lv) { Object.assign(m, loc(e, id)); touch ? (m.id = pid) : (m.btn = op === 'move' ? 0 : mapPointerButton(e.button)); }
    send(m);
  };
  on(wsEl, 'contextmenu', (e: Event) => cvId(e) && pd(e));
  sp('down move up cancel out').forEach((k) => on(wsEl, 'pointer' + k, ptr));

  // Plain wheel on <canvas> ALWAYS passes through to the Linux app; Alt+Wheel scrolls Niri columns in workspace mode.
  on(wsEl, 'wheel', (e: WheelEvent) => {
    if (e.altKey) {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) { pd(e); return; }
      if (onScroll(d > 0 ? 1 : -1) !== false) { pd(e); return; }
    }
    if (lockedWinId > 0) {
      pd(e);
      send({ t: 'wheel', winId: lockedWinId, x: 0, y: 0, ...normalizeWheel(e.deltaX, e.deltaY, e.deltaMode), ts: ets(e) });
      return;
    }
    const id = cvId(e);
    if (!id) return;
    pd(e);
    send({ t: 'wheel', winId: id, ...loc(e, id), ...normalizeWheel(e.deltaX, e.deltaY, e.deltaMode), ts: ets(e) });
  }, { passive: false });

  const isImeKey = (ev: KeyboardEvent) => comp || ev.isComposing || ev.key === 'Process' || ev.keyCode === 229;
  const isTextPass = (ev: KeyboardEvent) =>
    D.activeElement === imeEl && !ev.ctrlKey && !ev.altKey && !ev.metaKey &&
    (ev.key === 'Dead' || (typeof ev.key === 'string' && /[^\x00-\x7f]/.test(ev.key)));
  const emitKey = (id: number, code: number, down: boolean, ev: KeyboardEvent) => {
    const ms = (k: string) => !!ev.getModifierState?.(k);
    const m = buildModMasks(ev, ms('CapsLock'), ms('NumLock'));
    sendKey(id, code, down, m.mods | vMod, m.locked, ets(ev));
  };
  const onKey = (ev: KeyboardEvent) => {
    const c = ev.code, down = ev.type[3] === 'd';
    if (!down && navSwallowed.delete(c)) { pd(ev); return; }
    if (down && isModalOpen() && ev.key === 'Escape') { pd(ev); closeModal(); return; }
    if (isBlocked()) return;
    if (down) {
      if (isImeKey(ev) || isTextPass(ev)) return;
      const dm = /^Digit([1-9])$/.exec(c);
      if (dm && ev.altKey && ev.shiftKey && !ev.metaKey) {
        const targetWs = +dm[1];
        if (ev.ctrlKey) {
          if (onMoveWs) { if (!ev.repeat) onMoveWs(targetWs); pd(ev); navSwallowed.add(c); return; }
        } else if (onSwitchWs) {
          if (!ev.repeat) onSwitchWs(targetWs); pd(ev); navSwallowed.add(c); return;
        }
      }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (c === 'BracketLeft' || c === 'BracketRight')) {
        if (onNav(c === 'BracketLeft' ? -1 : 1) !== false) { pd(ev); navSwallowed.add(c); return; }
      }
      const id = fId(), code = codeToEvdev(c);
      if (!code || id == null) return;
      pd(ev); downSet.add(code);
      emitKey(id, code, true, ev);
      return;
    }
    const id = fId(), code = codeToEvdev(c);
    if (!code || id == null || !downSet.has(code)) return;
    if (!isImeKey(ev)) pd(ev);
    downSet.delete(code);
    emitKey(id, code, false, ev);
    if (!/Shift|Control|Alt|Meta|OS/.test(c)) syncMods(true);
  };
  on(W, 'keydown', onKey); on(W, 'keyup', onKey); on(W, 'blur', () => { setDropCol(null); releaseAllKeys(); }); on(W, 'focus', () => focusIme());
  on(W, 'paste', (e: ClipboardEvent) => {
    if (modalKind === 1) handlePaste(e, true);
    else if (!isBlocked()) handlePaste(e, false);
  });

  const dropTarget = (t: EventTarget | null): [HTMLElement, HTMLCanvasElement, number] | null => {
    const el = t as HTMLElement | null;
    const col = (el?.closest?.('.c') ?? (isCv(el) ? el.parentElement : el)) as HTMLElement | null;
    const id: number = (col as any)?._id || 0, cv = col?.firstChild;
    return id && isCv(cv) ? [col!, cv, id] : null;
  };
  const onDragMove = (e: DragEvent) => {
    const files = hasDragFiles(e), hit = dropTarget(e.target);
    if (hit && files && hasFeat('file-drop') && !lockedWinId && !isBlocked()) {
      pd(e); setEff(e, 'copy'); setDropCol(hit[0]);
    } else {
      setDropCol(null);
      if (files) pd(e), setEff(e, 'none');
    }
  };
  on(wsEl, 'dragenter', onDragMove);
  on(wsEl, 'dragover', onDragMove);
  on(wsEl, 'dragleave', (e: DragEvent) => {
    const col = dropTarget(e.target)?.[0] ?? e.target, rel = e.relatedTarget as Node | null;
    if (dropCol && col === dropCol && (!rel || !dropCol.contains?.(rel))) setDropCol(null);
  });
  on(wsEl, 'drop', (e: DragEvent) => {
    setDropCol(null);
    const hit = dropTarget(e.target);
    if (!hasDragFiles(e)) { if (hit) pd(e); return; }
    pd(e);
    if (!hit || isBlocked() || lockedWinId || !hasFeat('file-drop')) return;
    const pt = loc(e, hit[2], hit[1]), [files, skippedDir] = extractDropFiles(e.dataTransfer);
    if (!files.length) { if (skippedDir) err('Folders not supported'); focusIme(); return; }
    void uploadDropFiles(hit[2], pt.x, pt.y, files, true, skippedDir);
  });
  const onWinDrag = (e: DragEvent) => {
    if (e.defaultPrevented) return;
    setDropCol(null);
    const t = e.target as HTMLInputElement | null;
    if (t?.tagName === 'INPUT' && t.type === 'file') return;
    if (hasDragFiles(e) || (t?.tagName !== 'INPUT' && t?.tagName !== 'TEXTAREA')) {
      pd(e); if (e.type === 'dragover') setEff(e, 'none');
    }
  };
  on(W, 'dragover', onWinDrag); on(W, 'drop', onWinDrag); on(W, 'dragend', () => setDropCol(null));

  sp('start update end').forEach((k) => on(ime, 'composition' + k, (ev: CompositionEvent) => {
    if (copying || isBlocked()) return;
    const d = ev.data || '';
    if (k[0] === 's') { comp = true; compWinId = fId(); }
    else if (k[0] === 'u') { comp = true; if (compWinId == null) compWinId = fId(); sendIme('', d, 0, compWinId); }
    else {
      if (!comp) { ime.value = ''; return; }
      endComp(d);
      ime.value = '';
    }
  }));
  on(ime, 'input', (ev: any) => {
    if (copying || isBlocked() || comp || ev.isComposing) return;
    const it = ev.inputType || '';
    if (IGNORE_INPUT.test(it)) { ime.value = ''; return; }
    if (/Back/.test(it)) sendIme('', '', 1);
    else if (ime.value) sendIme(ime.value);
    ime.value = '';
  });
  on(ime, 'blur', () => { if (comp) { endComp(''); ime.value = ''; } });
  on(ime, 'copy', (e: Event) => { if (!copying) pd(e); });
  on(ime, 'cut', (e: Event) => { if (!copying) pd(e); });

  sp('Shift Ctrl Alt Super').forEach((lb, i) => btn(bar, lb, () => (vMod ^= MODS[i], syncMods())));
}

export function releaseAllKeys(targetWinId?: number | null): void {
  const id = typeof targetWinId === 'number' ? targetWinId : fId();
  if (id != null) downSet.forEach((c) => sendKey(id, c, false));
  downSet.clear(); navSwallowed.clear(); syncMods(true);
  if (comp) { endComp('', compWinId ?? id); if (imeEl) imeEl.value = ''; }
}

const hasDragFiles = (e: DragEvent): boolean =>
  !!e.dataTransfer && (!!e.dataTransfer.files?.length || arr(e.dataTransfer.types).includes('Files'));

const isDirItem = (it: DataTransferItem) => { try { return !!(it as any).webkitGetAsEntry?.()?.isDirectory; } catch { return false; } };
const extractDropFiles = (dt: DataTransfer | null | undefined): [File[], boolean] => {
  let dir = false;
  const items = arr(dt?.items).filter((it) => it.kind === 'file');
  const raw = items.some((it) => typeof it.getAsFile === 'function')
    ? items.map((it) => (isDirItem(it) ? (dir = true, null) : it.getAsFile?.()))
    : arr(dt?.files);
  return [raw.filter(isFileOk), dir];
};

const findPasteImage = (dt: DataTransfer | null | undefined): File | null => {
  if (!dt) return null;
  const items = arr(dt.items).filter((it) => (!it.kind || it.kind === 'file') && isImgMime(it.type));
  const best = pickImageMime(items.map((it) => it.type.toLowerCase()));
  const hit = best && items.find((it) => it.type.toLowerCase() === best)?.getAsFile?.();
  return hit || arr(dt.files).find((f) => isImgMime(f?.type)) || null;
};

const handlePaste = (e: ClipboardEvent, modal: boolean) => {
  const img = hasFeat(CIP) ? findPasteImage(e.clipboardData) : null;
  if (img) { pd(e); if (modal) closeModal(); void uploadClipImage(img); return; }
  const t = e.clipboardData?.getData('text');
  if (modal) { if (t) pd(e), sendClip(t), closeModal(); }
  else { if (e.target === imeEl) pd(e); sendClip(t); }
};

const postBin = async (url: string, headers: Record<string, string>, body: BodyInit, failLbl: string, signal?: AbortSignal) => {
  const res = await fetch(url, { method: 'POST', headers, body, signal });
  let j: any = null;
  try { j = await res.json(); } catch {}
  if (!res.ok || j?.ok === false) throw j?.msg || j?.error || `${failLbl} (${res.status})`;
  return j;
};

export async function uploadDropFiles(
  winId: number, x: number, y: number, files: readonly File[], doFocus = false, skippedDir = false,
): Promise<boolean> {
  const bad = dropBusy ? 'Upload in progress…' : validateDropFiles(files);
  if (bad) return err(bad), focusIme(), false;
  const tok = tokOf();
  if (!files.length || !tok) return false;
  if (doFocus) _foc(winId);
  const n = files.length, bid = n > 1 ? randomHex16() : '';
  const ac = dropAc = new AbortController(), dead = () => ac.signal.aborted;
  const gone = () => dead() || (tokOf() !== tok ? (note('', '', 0), true) : false);
  dropBusy = true;
  let last: any = null;
  try {
    for (let i = 0; i < n; i++) {
      if (gone()) return false;
      if (!_lay._wins.has(winId)) throw 'Window closed';
      const f = files[i];
      note(n > 1 ? `Uploading ${i + 1}/${n}…` : `Uploading ${f.name}…`, '', 0);
      last = await postBin('/drop', buildDropHeaders(tok, winId, x, y, f.name, f.type || '', i, n, bid), f, 'Drop failed', ac.signal);
    }
    if (gone()) return false;
    if (!last?.delivered) throw 'Drop incomplete';
    const suf = skippedDir ? ' (skipped folder)' : '', dir = last.guestDir || last.path;
    last.accepted === false
      ? note('Staged at ' + (dir || '/run/user/0/dnd') + suf, '', 4500)
      : ok(`Dropped ${n} file(s)${suf}`);
    return true;
  } catch (e: any) {
    if (dead() || e?.name === 'AbortError') return false;
    return err(e, 'Drop failed'), false;
  } finally {
    if (dropAc === ac) dropAc = null, dropBusy = false;
    focusIme();
  }
}

export async function uploadClipImage(blob: Blob): Promise<boolean> {
  const tok = tokOf();
  const bad = !tok ? 'Not connected'
    : !_h?.hasFeature(CIP) ? 'No image clipboard'
    : !blob?.size ? 'Empty image'
    : blob.size > MAX_CLIP_IMAGE_BYTES ? `Image exceeds ${formatBytes(MAX_CLIP_IMAGE_BYTES)}`
    : '';
  if (bad) return err(bad), false;
  try {
    await postBin('/clip/image', authHdr(tok, { 'Content-Type': blob.type || 'application/octet-stream' }), blob, 'Paste failed');
    setClipImg(null);
    return ok(`Pasted image (${formatBytes(blob.size)})`), true;
  } catch (e) {
    return err(e, 'Paste failed'), false;
  }
}

export const setKeyboardLock = (a: boolean): void => {
  if (!W.isSecureContext) return;
  try { ((W as any).navigator || nav).keyboard?.[a ? 'lock' : 'unlock']?.()?.catch?.(noop); } catch {}
};
const clp = () => (W.isSecureContext ? ((W as any).navigator || nav).clipboard : null);
const wt = (s: string) => { try { return clp()?.writeText?.(s); } catch { return; } };
const setClipImg = (img: RemoteClipImg | null) => { _h?.onClipState?.(lastClipImg = img); };
export const onRemoteClipboard = (m: ClipboardMsg): void => { setClipImg(null); wt(lastClip = m.text)?.catch?.(noop); };
export const onRemoteClipboardImg = (m: ClipboardImgMsg): void => setClipImg({ seq: m.seq, mime: m.mime, size: m.size });
export const clearRemoteClipboardImg = (): void => setClipImg(null);

export const pauseInput = (): void => { blurIme(); exitPointerLock(); releaseAllKeys(); };
const showModal = (kind: number, title: string, build: (pnl: HTMLElement, acts: HTMLElement) => HTMLElement | void) => {
  const m = modEl();
  if (!m) return;
  closeModal(false); pauseInput();
  modalKind = kind;
  const pnl = mk('div', 'pnl'), top = mk('div', 'row'), acts = mk('div', 'row');
  top.append(mk('b', '', title)); btn(top, '×', () => closeModal());
  pnl.append(top);
  const focEl = build(pnl, acts);
  pnl.append(acts);
  tx(m, ''); m.append(pnl); m.hidden = false;
  _h?.onModalChange?.(true);
  try { focEl?.focus?.(); } catch {}
};

export const openPasteModal = (): void => showModal(1, 'Paste', (pnl, acts) => {
  const imgOk = hasFeat(CIP), ta = mk('textarea', 'inp');
  ta.rows = 3;
  ta.placeholder = 'Press Ctrl+V to paste text' + (imgOk ? ' or image' : '');
  pnl.append(ta);
  if (imgOk) {
    const fi = mk('input'); fi.type = 'file'; fi.accept = 'image/*'; fi.hidden = true;
    on(fi, 'change', () => { const f = fi.files?.[0]; if (f) { closeModal(); void uploadClipImage(f); } });
    btn(acts, 'Image…', () => fi.click()); acts.append(fi);
  }
  btn(acts, 'Send', () => { if (ta.value) sendClip(ta.value); closeModal(); });
  btn(acts, 'Cancel', () => closeModal());
  return ta;
});

export const pasteClipboard = async (): Promise<void> => {
  const c = clp();
  if (c) {
    let readOk = false, img: Blob | null = null, txt = '';
    if (hasFeat(CIP) && c.read) {
      try {
        for (const it of await c.read()) {
          const m = pickImageMime(it.types || []), tp = 'text/plain';
          if (m) { img = await it.getType(m); break; }
          if (!txt && it.types?.includes(tp)) txt = await (await it.getType(tp)).text();
        }
        readOk = true;
      } catch {}
    }
    if (img) { await uploadClipImage(img); focusIme(); return; }
    if (!txt && !readOk) try { txt = (await c.readText?.()) || ''; } catch {}
    if (txt) { sendClip(txt); focusIme(); return; }
  }
  modEl() ? openPasteModal() : (sendClip(prompt('Paste')), focusIme());
};

async function blobToPng(blob: Blob, fb: string): Promise<Blob> {
  if (/^image\/png\b/i.test(blob.type || fb || PNG)) return blob.type.toLowerCase() === PNG ? blob : new Blob([blob], { type: PNG });
  const bmp = await createImageBitmap(blob);
  try {
    const cv = mk('canvas'); cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext('2d')!.drawImage(bmp, 0, 0);
    return await new Promise<Blob>((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(0)), PNG));
  } finally { bmp.close?.(); }
}

export const openImgModal = (blob: Blob, mime: string): void => showModal(2, `${CI_LBL} (${formatBytes(blob.size)})`, (pnl, acts) => {
  const url = activeObjUrl = URL.createObjectURL(blob), im = mk('img', 'prv');
  im.src = url; im.alt = CI_LBL;
  pnl.append(im, mk('p', 'msg', 'Right-click image to copy'));
  btn(acts, 'Download', () => {
    const a = mk('a'); a.href = url; a.download = 'clipboard.' + mimeToExt(mime);
    D.body?.append?.(a); a.click(); a.remove?.();
  });
  return btn(acts, 'Close', () => closeModal());
});

async function copyClipImage(): Promise<void> {
  const img = lastClipImg, tok = tokOf();
  if (!img || !tok) return focusIme();
  const stale = () => !tokOf() || lastClipImg !== img;
  const fetchP: Promise<[Blob, string]> = fetch('/clip/image?seq=' + img.seq, { headers: authHdr(tok) }).then(async (res) => {
    if (!res.ok) {
      const nf = res.status === 404;
      if (nf && lastClipImg === img) setClipImg(null);
      throw nf ? 'Image expired' : `Copy failed (${res.status})`;
    }
    const raw = await res.blob();
    if (!raw?.size) throw 'Empty image';
    return [raw, raw.type || img.mime || PNG];
  });
  const c = clp(), CI = (globalThis as any).ClipboardItem;
  let writeP: Promise<void> | null = null;
  if (c?.write && typeof CI === 'function') {
    try {
      const pngP = fetchP.then(([raw, mime]) => blobToPng(raw, mime));
      pngP.catch(noop);
      writeP = c.write([new CI({ [PNG]: pngP })]);
      writeP?.catch?.(noop);
    } catch { writeP = null; }
  }
  let got: [Blob, string];
  try { got = await fetchP; }
  catch (e) { err(e, 'Copy failed'); return focusIme(); }
  if (stale()) return;
  if (writeP) {
    try { await writeP; return ok('Copied image'), focusIme(); } catch {}
    if (stale()) return;
  }
  openImgModal(got[0], got[1]);
}

const fbCopy = () => {
  if (!imeEl) return;
  const wasFocused = D.activeElement === imeEl;
  if (comp) endComp('');
  copying = true;
  try {
    imeEl.value = lastClip;
    imeEl.focus?.({ preventScroll: true });
    imeEl.select?.();
    imeEl.setSelectionRange?.(0, 9e9);
    D.execCommand('copy');
  } catch {}
  imeEl.value = '';
  copying = false;
  if (!wasFocused && (lastTouch || _isBlocked() || lockedWinId > 0 || pendingLockWinId > 0)) imeEl.blur?.();
  else focusIme();
};
export const copyClipboard = (): Promise<void> | void => {
  if (lastClipImg) return copyClipImage();
  if (!lastClip) { focusIme(); return; }
  const p = wt(lastClip);
  if (p?.then) p.then(() => focusIme(), fbCopy);
  else fbCopy();
};
