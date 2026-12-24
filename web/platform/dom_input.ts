// Browser DOM input bridge: delegated per-window pointer/touch/wheel with object-fit:contain
// coordinate mapping, Pointer Lock relative mouse capture, keyboard + fullscreen lock + Niri
// Alt+[/] and Alt+Wheel navigation, touch modifier bar (XKB bitmask), hidden textarea IME
// composition, bidirectional clipboard.

import { buildModMasks, codeToEvdev, computeContainRect, mapPointerButton, normalizeWheel } from '../core/input_map.ts';
import { getFocusedWinId, getTile, type LayoutState } from '../core/layout.ts';
import { MAX_CLIPBOARD_BYTES, type ClipboardMsg, type ControlMessage, type PointerOp } from '../core/proto.ts';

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
export const mk = <K extends keyof HTMLElementTagNameMap>(t: K): HTMLElementTagNameMap[K] => D.createElement(t);
export const btn = (p: Element, lb: string, fn: () => void): HTMLButtonElement => {
  const b = mk('button'); tx(b, lb); b.onclick = fn; p.append(b); return b;
};
const cl = (v: number, m: number) => (v < 0 ? 0 : v > m ? m : v), ets = (e: Event) => e.timeStamp | 0, sp = (s: string) => s.split(' ');
const utf8Len = (s: string) => (s ? enc.encode(s).length : 0);
const cvElId = (t: EventTarget | null) =>
  (t as HTMLElement)?.tagName === 'CANVAS' ? ((t as HTMLElement).parentElement as any)?._id || 0 : 0;

let _send: (m: ControlMessage) => void, _lay: LayoutState, _isBlocked: () => boolean = () => false, _onLock: () => void = noop;
let imeEl: HTMLTextAreaElement, barEl: HTMLElement;
let vMod = 0, comp = false, compWinId: number | null = null, copying = false, lastTouch = false, cSeq = 0, lastClip = '';
let lockedWinId = 0, pendingLockWinId = 0, swallowLockPid: number | null = null, swallowLockBtn = -1;
let lockFallback = false, sawFallbackErr = false, noUnadj = false, ignoreErrs = 0, lastUnlockAt = 0;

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
  lockFallback = false;
  swallowLockPid = null;
  swallowLockBtn = -1;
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
  swallowLockPid = null;
  swallowLockBtn = -1;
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
  isBlocked: () => boolean, onNav: (delta: number) => void, onScroll: (delta: number) => void,
  wsEl: HTMLElement, ime: HTMLTextAreaElement, bar: HTMLElement, onLock: () => void = noop,
): void {
  _send = send; _lay = lay; _isBlocked = isBlocked; _onLock = onLock; imeEl = ime; barEl = bar;
  comp = copying = false; compWinId = null;
  downSet.clear(); navSwallowed.clear();
  if (imeEl) imeEl.value = '';
  lastTouch = !!W.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches;
  on(D, 'pointerdown', (e: PointerEvent) => { lastTouch = e.pointerType === 'touch'; }, { capture: true });
  on(bar, 'mousedown', pd);
  on(W, 'resize', clampIme);

  const cvId = (e: Event) => cvElId(e.target);
  const loc = (e: MouseEvent, id: number) => {
    const cv = e.target as HTMLCanvasElement, t = getTile(lay, id), r = cv.getBoundingClientRect();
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
    if (swallowLockPid === pid && swallowLockBtn >= 0 && !(buttons & BTN_MASK[swallowLockBtn])) {
      swallowLockPid = null;
      swallowLockBtn = -1;
    }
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
      if (k === 'cancel') { if (swallowLockPid === pid) swallowLockPid = null, swallowLockBtn = -1; return; }
      if (op === 'down') swallowLockPid = null, swallowLockBtn = -1;
      if (swallowLockPid === pid && op === 'up' && (swallowLockBtn < 0 || e.button === swallowLockBtn)) {
        swallowLockPid = null;
        swallowLockBtn = -1;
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
        if (op === 'up' || k === 'cancel') { swallowLockPid = null; swallowLockBtn = -1; return; }
        if (op === 'move') return;
        if (op === 'down') swallowLockPid = null, swallowLockBtn = -1;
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

  // Plain wheel on <canvas> ALWAYS passes through to the Linux app; Alt+Wheel scrolls Niri columns.
  on(wsEl, 'wheel', (e: WheelEvent) => {
    if (e.altKey) {
      pd(e);
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (d) onScroll(d > 0 ? 1 : -1);
      return;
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
  const onKey = (ev: KeyboardEvent) => {
    if (isBlocked()) return;
    const c = ev.code, down = ev.type[3] === 'd';
    if (down) {
      if (isImeKey(ev) || isTextPass(ev)) return;
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (c === 'BracketLeft' || c === 'BracketRight')) {
        pd(ev); navSwallowed.add(c); onNav(c === 'BracketLeft' ? -1 : 1); return;
      }
      const id = fId(), code = codeToEvdev(c);
      if (!code || id == null) return;
      pd(ev);
      downSet.add(code);
      const ms = (k: string) => !!ev.getModifierState?.(k);
      const m = buildModMasks(ev, ms('CapsLock'), ms('NumLock'));
      sendKey(id, code, true, m.mods | vMod, m.locked, ets(ev));
      return;
    }
    if (navSwallowed.delete(c)) { pd(ev); return; }
    const id = fId(), code = codeToEvdev(c);
    if (!code || id == null || !downSet.has(code)) return;
    if (!isImeKey(ev)) pd(ev);
    downSet.delete(code);
    const ms = (k: string) => !!ev.getModifierState?.(k);
    const m = buildModMasks(ev, ms('CapsLock'), ms('NumLock'));
    sendKey(id, code, false, m.mods | vMod, m.locked, ets(ev));
    if (!/Shift|Control|Alt|Meta|OS/.test(c)) syncMods(true);
  };
  on(W, 'keydown', onKey); on(W, 'keyup', onKey); on(W, 'blur', () => releaseAllKeys()); on(W, 'focus', () => focusIme());
  on(W, 'paste', (e: ClipboardEvent) => {
    if (isBlocked()) return;
    if (e.target === imeEl) pd(e);
    sendClip(e.clipboardData?.getData('text'));
  });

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

export const setKeyboardLock = (a: boolean): void => {
  if (!W.isSecureContext) return;
  try { (nav as any).keyboard?.[a ? 'lock' : 'unlock']?.()?.catch?.(noop); } catch {}
};
const clp = () => (W.isSecureContext ? nav.clipboard : null);
const wt = (s: string) => { try { return clp()?.writeText?.(s); } catch { return; } };
export const onRemoteClipboard = (m: ClipboardMsg): void => { wt(lastClip = m.text)?.catch?.(noop); };
export const pasteClipboard = async (): Promise<void> => {
  let t: string | void | null = null;
  try { t = await clp()?.readText?.(); } catch {}
  sendClip(t || prompt('Paste'));
  focusIme();
};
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
export const copyClipboard = (): void => {
  if (!lastClip) { focusIme(); return; }
  const p = wt(lastClip);
  if (p?.then) p.then(() => focusIme(), fbCopy);
  else fbCopy();
};
