// Atomic layout snapshot ring (8 epochs), per-stream ptsUs->epoch ring (16 entries),
// stream/window diffing, and Niri horizontal scrolling column workspace model.
// Pure logic: zero DOM or browser APIs.

import { DEFAULT_WORKSPACE, isValidWorkspace, type LayoutMsg, type LayoutStream, type LayoutTile, type WinMetaMsg } from './proto.ts';

export const EPOCH_RING_SIZE = 8, PTS_RING_SIZE = 16, DUAL_COL_MIN_W = 720;

export type ColumnMode = 1 | 2;
export interface Viewport { w: number; h: number; }
export interface WindowFrame {
  winId: number; streamId: number;
  lw: number; lh: number; scale: number;
  title: string; appId: string; parentWinId: number;
  focused: boolean; imeActive: boolean; ptrLocked: boolean; claimed: boolean; ws: number;
}
export interface LayoutDiff {
  addedStreams: LayoutStream[]; updatedStreams: LayoutStream[]; removedStreams: number[];
  addedWindows: LayoutTile[]; updatedWindows: LayoutTile[]; removedWindows: number[];
}

export interface LayoutState {
  _eps: LayoutMsg[];
  _pts: Map<number, [number, number][]>;
  _order: number[];
  _wins: Map<number, WindowFrame>;
  _cols: ColumnMode;
  _scrollIdx: number;
  _focusedId: number | null;
  _wsViewers: number[];
  _wsFilter: number;
  _wsMem: Map<number, [number, number | null]>;
}

const cl = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const last = (s: LayoutState) => s._eps.at(-1);
const activeOrder = (s: LayoutState): number[] =>
  s._wsFilter > 0 ? s._order.filter((id) => (s._wins.get(id)?.ws ?? DEFAULT_WORKSPACE) === s._wsFilter) : s._order;

export const createLayoutState = (): LayoutState => ({
  _eps: [], _pts: new Map(), _order: [], _wins: new Map(),
  _cols: 1, _scrollIdx: 0, _focusedId: null,
  _wsViewers: [], _wsFilter: 0, _wsMem: new Map(),
});

export const getLatestLayout = (s: LayoutState): LayoutMsg | null => last(s) ?? null;
export const getExactEpoch = (s: LayoutState, ep: number): LayoutMsg | null => s._eps.findLast((e) => e.epoch === ep) ?? null;
export const resolveEpoch = (s: LayoutState, ep: number): LayoutMsg | null => getExactEpoch(s, ep) ?? getLatestLayout(s);
export const lookupLayoutEpoch = (s: LayoutState, sid: number, ptsUs: number): number | null =>
  s._pts.get(sid)?.findLast((x) => x[0] === ptsUs)?.[1] ?? null;

export function recordFramePts(s: LayoutState, sid: number, ptsUs: number, ep: number): void {
  let a = s._pts.get(sid);
  if (!a) s._pts.set(sid, (a = []));
  if (a.push([ptsUs, ep]) > PTS_RING_SIZE) a.shift();
}

export function resolveLayoutForFrame(s: LayoutState, sid: number, ptsUs: number): LayoutMsg | null {
  const ep = s._pts.get(sid)?.findLast((x) => x[0] === ptsUs)?.[1];
  return (ep != null && s._eps.findLast((e) => e.epoch === ep)) || last(s) || null;
}

export const getTile = (s: LayoutState, id: number): LayoutTile | undefined => last(s)?.tiles.find((t) => t.winId === id);

export const getEffectiveCols = (s: LayoutState, vp: Viewport): ColumnMode =>
  s._cols === 2 && vp.w >= DUAL_COL_MIN_W && vp.w * 10 >= vp.h * 11 && activeOrder(s).length >= 2 ? 2 : 1;

export const clampScroll = (s: LayoutState, vp: Viewport): number => {
  const maxIdx = Math.max(0, activeOrder(s).length - getEffectiveCols(s, vp));
  return (s._scrollIdx = cl(s._scrollIdx, 0, maxIdx));
};

export const getOrderedWindows = (s: LayoutState): WindowFrame[] =>
  activeOrder(s).map((id) => s._wins.get(id)!).filter(Boolean);

export const getAllWindows = (s: LayoutState): WindowFrame[] =>
  s._order.map((id) => s._wins.get(id)!).filter(Boolean);

export const getVisibleWinIds = (s: LayoutState, vp: Viewport): number[] => {
  const ord = activeOrder(s), n = ord.length;
  if (!n) return [];
  const eff = getEffectiveCols(s, vp);
  const start = cl(s._scrollIdx, 0, Math.max(0, n - eff));
  return ord.slice(start, start + eff);
};

export const getFocusedWinId = (s: LayoutState): number | null => {
  const ord = activeOrder(s);
  if (s._focusedId != null && ord.includes(s._focusedId)) return s._focusedId;
  for (const id of ord) if (s._wins.get(id)?.focused) return id;
  return ord[0] ?? null;
};

export function scrollToWindow(s: LayoutState, winId: number, vp: Viewport): boolean {
  const ord = activeOrder(s), idx = ord.indexOf(winId);
  if (idx < 0) return false;
  const eff = getEffectiveCols(s, vp);
  const maxIdx = Math.max(0, ord.length - eff);
  let cur = cl(s._scrollIdx, 0, maxIdx);
  if (idx < cur) cur = idx;
  else if (idx >= cur + eff) cur = idx - eff + 1;
  s._scrollIdx = cl(cur, 0, maxIdx);
  return true;
}

export function focusWindow(s: LayoutState, winId: number, vp: Viewport): boolean {
  const ord = activeOrder(s);
  if (!ord.includes(winId)) return false;
  s._focusedId = winId;
  for (const id of ord) s._wins.get(id)!.focused = id === winId;
  scrollToWindow(s, winId, vp);
  return true;
}

export function setColumnMode(s: LayoutState, cols: ColumnMode, vp: Viewport): ColumnMode {
  s._cols = cols === 2 ? 2 : 1;
  clampScroll(s, vp);
  if (s._focusedId != null && activeOrder(s).includes(s._focusedId)) scrollToWindow(s, s._focusedId, vp);
  return getEffectiveCols(s, vp);
}

export function scrollColumns(s: LayoutState, delta: number, vp: Viewport): boolean {
  const eff = getEffectiveCols(s, vp);
  const maxIdx = Math.max(0, activeOrder(s).length - eff);
  const prev = cl(s._scrollIdx, 0, maxIdx);
  const next = cl(prev + Math.trunc(delta), 0, maxIdx);
  s._scrollIdx = next;
  return next !== prev;
}

export function setActiveWorkspace(s: LayoutState, ws: number, vp: Viewport): boolean {
  if (!isValidWorkspace(ws) || s._wsFilter === ws) return false;
  if (s._wsFilter > 0) s._wsMem.set(s._wsFilter, [s._scrollIdx, s._focusedId]);
  s._wsFilter = ws;
  const mem = s._wsMem.get(ws);
  s._scrollIdx = mem ? mem[0] : 0;
  s._focusedId = mem ? mem[1] : null;
  const ord = activeOrder(s);
  if (!ord.length) {
    s._scrollIdx = 0;
    s._focusedId = null;
  } else {
    clampScroll(s, vp);
    if (s._focusedId == null || !ord.includes(s._focusedId)) {
      s._focusedId = ord.find((id) => s._wins.get(id)?.focused) ?? getVisibleWinIds(s, vp).at(-1) ?? ord[0];
    }
    if (s._focusedId != null) scrollToWindow(s, s._focusedId, vp);
    for (const id of ord) s._wins.get(id)!.focused = id === s._focusedId;
  }
  return true;
}

export function commitLayout(s: LayoutState, msg: LayoutMsg, vp: Viewport): number[] {
  const W = s._wins, ts = msg.tiles;
  const prevActive = activeOrder(s);
  s._pts.forEach((_, id) => msg.streams.some((x) => x.id === id) || s._pts.delete(id));
  s._wsViewers = Array.isArray(msg.wsViewers) ? msg.wsViewers.filter(isValidWorkspace) : [];

  const present = new Set<number>(), added: number[] = [], enteredActiveWs: number[] = [];
  for (const t of ts) {
    present.add(t.winId);
    const tws = isValidWorkspace(t.ws) ? t.ws : DEFAULT_WORKSPACE;
    const f = W.get(t.winId), oldWs = f ? f.ws : 0;
    const d: WindowFrame = {
      winId: t.winId, streamId: t.streamId, lw: t.lw, lh: t.lh, scale: t.scale,
      title: t.title, appId: t.appId, parentWinId: t.parentWinId,
      focused: t.focused, imeActive: t.imeActive, ptrLocked: !!t.ptrLocked, claimed: !!t.claimed, ws: tws,
    };
    if (f) Object.assign(f, d);
    else W.set(t.winId, d), s._order.push(t.winId), added.push(t.winId);
    if (s._wsFilter === 0 ? !f : tws === s._wsFilter && oldWs !== s._wsFilter) enteredActiveWs.push(t.winId);
  }

  const nextOrder: number[] = [];
  for (const id of s._order) {
    if (present.has(id)) nextOrder.push(id);
    else W.delete(id);
  }
  s._order = nextOrder;

  const ord = activeOrder(s), nextActiveSet = new Set(ord);
  let shiftLeft = 0;
  for (let i = 0; i < prevActive.length; i++) {
    if (!nextActiveSet.has(prevActive[i]) && i < s._scrollIdx) shiftLeft++;
  }
  if (shiftLeft) s._scrollIdx = Math.max(0, s._scrollIdx - shiftLeft);

  if (s._eps.push(msg) > EPOCH_RING_SIZE) s._eps.shift();

  if (enteredActiveWs.length) {
    const target = enteredActiveWs.findLast((id) => W.get(id)?.focused) ?? enteredActiveWs[enteredActiveWs.length - 1];
    focusWindow(s, target, vp);
  } else if (!ord.length) {
    s._scrollIdx = 0;
    s._focusedId = null;
  } else {
    clampScroll(s, vp);
    if (s._focusedId == null || !nextActiveSet.has(s._focusedId)) {
      s._focusedId = ts.find((t) => t.focused && nextActiveSet.has(t.winId))?.winId ?? getVisibleWinIds(s, vp).at(-1) ?? ord[0] ?? null;
    }
    for (const id of ord) W.get(id)!.focused = id === s._focusedId;
  }
  return added;
}

// Full diff + commit (tree-shaken out of web bundle; used by tests and native ports).
export function applyLayout(s: LayoutState, msg: LayoutMsg, vp: Viewport = { w: 1280, h: 720 }): LayoutDiff {
  const cur = getLatestLayout(s), pS = cur?.streams ?? [], pT = cur?.tiles ?? [];
  const addedStreams = msg.streams.filter((x) => !pS.some((o) => o.id === x.id));
  const updatedStreams = msg.streams.filter((x) => pS.some((o) => o.id === x.id && (o.codec !== x.codec || o.w !== x.w || o.h !== x.h || o.fps !== x.fps)));
  const removedStreams = pS.filter((o) => !msg.streams.some((x) => x.id === o.id)).map((o) => o.id);
  const addedWindows = msg.tiles.filter((x) => !pT.some((o) => o.winId === x.winId));
  const updatedWindows = msg.tiles.filter((x) => pT.some((o) => o.winId === x.winId));
  const removedWindows = pT.filter((o) => !msg.tiles.some((x) => x.winId === o.winId)).map((o) => o.winId);
  commitLayout(s, msg, vp);
  return { addedStreams, updatedStreams, removedStreams, addedWindows, updatedWindows, removedWindows };
}

export const applyWinMeta = (s: LayoutState, m: WinMetaMsg): WindowFrame | null => {
  const f = s._wins.get(m.winId);
  if (f) {
    if (m.title != null) f.title = m.title;
    if (m.imeActive != null) f.imeActive = m.imeActive;
    if (m.ptrLocked != null) f.ptrLocked = m.ptrLocked;
  }
  return f ?? null;
};

export const resetLayout = (s: LayoutState): void => {
  s._pts.clear(); s._wins.clear(); s._wsMem.clear(); s._wsViewers = [];
  s._order.length = s._eps.length = s._scrollIdx = 0; s._focusedId = null;
};
