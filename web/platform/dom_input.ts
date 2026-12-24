// Browser DOM input bridge: delegated per-window pointer/touch/wheel with object-fit:contain
// coordinate mapping, Pointer Lock relative mouse capture, keyboard + fullscreen lock + Niri
// Alt+[/] and Alt+Wheel navigation, touch modifier bar (XKB bitmask), hidden textarea IME
// composition, bidirectional clipboard.

import { buildModMasks, codeToEvdev, computeContainRect, mapPointerButton, normalizeWheel } from '../core/input_map.ts';
import { getFocusedWinId, getTile, type LayoutState } from '../core/layout.ts';
import { MAX_CLIPBOARD_BYTES, type ClipboardMsg, type ControlMessage, type PointerOp } from '../core/proto.ts';

const downSet = new Set<number>(), navSwallowed = new Set<string>(), MODS = [1, 4, 8, 64], BTN_MASK = [1, 4, 2, 8, 16];
const lockedBtns = new Set<number>(), lockDenied = new Set<number>();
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
const cvElId = (t: EventTarget | null) =>
  (t as HTMLElement)?.tagName === 'CANVAS' ? ((t as HTMLElement).parentElement as any)?._id || 0 : 0;

let _send: (m: ControlMessage) => void, _lay: LayoutState, _isBlocked: () => boolean = () => false, _onLock: () => void = noop;
let imeEl: HTMLTextAreaElement, barEl: HTMLElement;
let vMod = 0, comp = false, cSeq = 0, lastClip = '';
let lockedWinId = 0, pendingLockWinId = 0, swallowLockPid: number | null = null, lockFallback = false;

const fId = () => getFocusedWinId(_lay);
const syncMods = (z?: boolean) => { if (z) vMod = 0; MODS.forEach((m, i) => tog(barEl.children[i], 'on', !!(vMod & m))); };
const sendKey = (winId: number, code: number, down: boolean, mods = 0, locked = -1, ts = 0) =>
  _send({ t: 'key', winId, code, down, mods, locked, ts });
const sendClip = (text?: string | null) => text && new Blob([text]).size <= MAX_CLIPBOARD_BYTES && _send({ t: 'clipboard', text, seq: ++cSeq });

const onLockFail = (winId: number) => {
  lockFallback = false;
  if (lockedWinId !== winId && pendingLockWinId === winId) {
    lockDenied.add(winId);
    pendingLockWinId = 0;
  }
  swallowLockPid = null;
  _onLock();
};

const reqLock = (cv: HTMLCanvasElement, winId: number) => {
  if (!cv?.requestPointerLock) { pendingLockWinId = winId; onLockFail(winId); return; }
  pendingLockWinId = winId;
  const fallback = () => {
    lockFallback = false;
    if (lockedWinId === winId) return;
    pendingLockWinId = winId;
    try {
      const p2: any = cv.requestPointerLock();
      if (p2?.catch) p2.catch(() => onLockFail(winId));
    } catch { onLockFail(winId); }
  };
  try {
    lockFallback = true;
    const p: any = (cv as any).requestPointerLock({ unadjustedMovement: true });
    if (p?.catch) p.catch(fallback);
    else lockFallback = false;
  } catch { fallback(); }
};

export const getLockedWinId = (): number => lockedWinId;

export const requestWinPointerLock = (cv: HTMLCanvasElement, winId: number): void => {
  lockDenied.delete(winId);
  reqLock(cv, winId);
};

export const exitPointerLock = (): void => {
  if (D.pointerLockElement) { try { D.exitPointerLock?.(); } catch {} }
};

export const clearPointerLockState = (): void => {
  lockedWinId = pendingLockWinId = 0;
  swallowLockPid = null;
  lockFallback = false;
  lockedBtns.clear();
  lockDenied.clear();
};

export function syncPointerLock(lay: LayoutState): void {
  if (lockedWinId > 0) {
    const f = lay._wins.get(lockedWinId);
    if (!f || !f.ptrLocked || f.streamId <= 0 || _isBlocked() || getFocusedWinId(lay) !== lockedWinId) {
      exitPointerLock();
    }
  }
  lockDenied.forEach((id) => { if (!lay._wins.get(id)?.ptrLocked) lockDenied.delete(id); });
}

export function initInput(
  send: (m: ControlMessage) => void, lay: LayoutState, foc: (id: number) => void,
  isBlocked: () => boolean, onNav: (delta: number) => void, onScroll: (delta: number) => void,
  wsEl: HTMLElement, ime: HTMLTextAreaElement, bar: HTMLElement, onLock: () => void = noop,
): void {
  _send = send; _lay = lay; _isBlocked = isBlocked; _onLock = onLock; imeEl = ime; barEl = bar;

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
    if (nextId === lockedWinId) { _onLock(); return; }
    const prevId = lockedWinId;
    if (prevId > 0) {
      lockedBtns.forEach((btn) => send({ t: 'pointer', winId: prevId, op: 'up', btn, src: 'mouse', ts: 0 }));
      lockedBtns.clear();
      releaseAllKeys();
      send({ t: 'win_ctrl', winId: prevId, op: 'ptr_lock', ptrLocked: false });
    }
    lockedWinId = nextId;
    if (nextId > 0) {
      lockDenied.delete(nextId);
      send({ t: 'win_ctrl', winId: nextId, op: 'ptr_lock', ptrLocked: true });
    }
    _onLock();
  });

  on(D, 'pointerlockerror', () => {
    if (lockFallback) return;
    if (pendingLockWinId > 0) { lockDenied.add(pendingLockWinId); pendingLockWinId = 0; }
    swallowLockPid = null;
    _onLock();
  });

  const ptr = (e: PointerEvent) => {
    const id = cvId(e);
    if (!id) return;
    const k = e.type.slice(7), pt = e.pointerType, touch = pt === 'touch', pid = e.pointerId;
    const op: PointerOp = k === 'cancel' ? 'up' : k === 'out' ? 'leave' : (k as PointerOp), lv = op === 'leave';
    const curLock = lockedWinId;
    if (curLock > 0 && !touch) {
      if (lv) return;
      if (k === 'cancel') { if (swallowLockPid === pid) swallowLockPid = null; return; }
      if (op === 'down') swallowLockPid = null;
      if (swallowLockPid === pid && op === 'up') { swallowLockPid = null; return; }
      if (op === 'move') {
        const dx = e.movementX || 0, dy = e.movementY || 0;
        if (dx || dy) send({ t: 'pointer', winId: curLock, op: 'rel', dx, dy, src: 'mouse', ts: ets(e) });
        if (e.button >= 0 && e.buttons > 0 && swallowLockPid !== pid) {
          const b = mapPointerButton(e.button);
          if (b) {
            const dn = !!(e.buttons & BTN_MASK[e.button]);
            if (dn !== lockedBtns.has(b)) {
              dn ? lockedBtns.add(b) : lockedBtns.delete(b);
              send({ t: 'pointer', winId: curLock, op: dn ? 'down' : 'up', btn: b, src: 'mouse', ts: ets(e) });
            }
          }
        }
        return;
      }
      if (op === 'down' || op === 'up') {
        pd(e);
        const b = mapPointerButton(e.button);
        if (b) {
          op === 'down' ? lockedBtns.add(b) : lockedBtns.delete(b);
          send({ t: 'pointer', winId: curLock, op, btn: b, src: 'mouse', ts: ets(e) });
        }
        return;
      }
    }
    if (!curLock) {
      if (swallowLockPid === pid) {
        if (op === 'up' || k === 'cancel') { swallowLockPid = null; return; }
        if (op === 'move') return;
        if (op === 'down') swallowLockPid = null;
      }
      if (op === 'down' && !touch && !isBlocked()) {
        const frame = lay._wins.get(id);
        if (frame?.ptrLocked && frame.streamId > 0 && !lockDenied.has(id) && typeof (e.target as HTMLCanvasElement).requestPointerLock === 'function') {
          pd(e); (D.activeElement as HTMLElement | null)?.blur?.(); foc(id);
          swallowLockPid = pid;
          reqLock(e.target as HTMLCanvasElement, id);
          return;
        }
      }
    }
    if (op === 'down') {
      pd(e); (D.activeElement as HTMLElement | null)?.blur?.(); foc(id); cap(e.target as Element, pid);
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

  const onKey = (ev: KeyboardEvent) => {
    if (isBlocked() || comp || ev.isComposing) return;
    const c = ev.code, down = ev.type[3] === 'd';
    if (down && ev.altKey && !ev.ctrlKey && !ev.metaKey && (c === 'BracketLeft' || c === 'BracketRight')) {
      pd(ev); navSwallowed.add(c); onNav(c === 'BracketLeft' ? -1 : 1); return;
    }
    if (!down && navSwallowed.delete(c)) { pd(ev); return; }
    const id = fId(), code = codeToEvdev(c);
    if (!code || id == null) return;
    pd(ev);
    const ms = (k: string) => ev.getModifierState(k);
    down ? downSet.add(code) : downSet.delete(code);
    const m = buildModMasks(ev, ms('CapsLock'), ms('NumLock'));
    sendKey(id, code, down, m.mods | vMod, m.locked, ets(ev));
    if (!down && !/Shift|Control|Alt|Meta|OS/.test(c)) syncMods(true);
  };
  on(W, 'keydown', onKey); on(W, 'keyup', onKey); on(W, 'blur', releaseAllKeys);
  on(W, 'paste', (e: ClipboardEvent) => !isBlocked() && sendClip(e.clipboardData?.getData('text')));

  const sendIme = (commit = '', preedit = '', delBefore = 0) => {
    const winId = fId();
    if (winId != null) send({ t: 'ime', winId, commit, preedit, cursor: preedit.length, delBefore, delAfter: 0 });
  };
  sp('start update end').forEach((k) => on(ime, 'composition' + k, (ev: CompositionEvent) => {
    const d = ev.data || '';
    k[0] === 's' ? (comp = true) : k[0] === 'u' ? sendIme('', d) : (comp = false, sendIme(d), ime.value = '');
  }));
  on(ime, 'input', (ev: any) => !comp && (
    /Back/.test(ev.inputType) ? sendIme('', '', 1) : ime.value && sendIme(ime.value),
    ime.value = ''
  ));

  sp('Shift Ctrl Alt Super').forEach((lb, i) => btn(bar, lb, () => (vMod ^= MODS[i], syncMods())));
}

export function releaseAllKeys(): void {
  const id = fId();
  if (id != null) downSet.forEach((c) => sendKey(id, c, false));
  downSet.clear(); navSwallowed.clear(); syncMods(true);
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
};
const fbCopy = () => {
  try { imeEl.value = lastClip; imeEl.focus(); imeEl.select(); imeEl.setSelectionRange(0, 9e9); D.execCommand('copy'); } catch {}
  imeEl.value = '';
};
export const copyClipboard = (): void => { if (lastClip) wt(lastClip)?.catch?.(fbCopy) || fbCopy(); };
