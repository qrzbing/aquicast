// Atomic layout snapshot ring (8 epochs), per-stream ptsUs->epoch ring (16 entries),
// stream/window diffing, and Niri horizontal scrolling column workspace model.
// Pure logic: zero DOM or browser APIs.

import type { LayoutMsg, LayoutStream, LayoutTile, WinMetaMsg } from './proto.ts';

export const EPOCH_RING_SIZE = 8, PTS_RING_SIZE = 16, DUAL_COL_MIN_W = 720;

export type ColumnMode = 1 | 2;
export interface Viewport { w: number; h: number; }
export interface WindowFrame {
  winId: number; streamId: number;
  lw: number; lh: number; scale: number;
  title: string; appId: string; parentWinId: number;
  focused: boolean; imeActive: boolean;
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
}

const cl = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const last = (s: LayoutState) => s._eps.at(-1);

export const createLayoutState = (): LayoutState => ({
  _eps: [], _pts: new Map(), _order: [], _wins: new Map(),
  _cols: 1, _scrollIdx: 0, _focusedId: null,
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
  s._cols === 2 && vp.w >= DUAL_COL_MIN_W && s._order.length > 1 ? 2 : 1;

export const clampScroll = (s: LayoutState, vp: Viewport): number => {
  const maxIdx = Math.max(0, s._order.length - getEffectiveCols(s, vp));
  return (s._scrollIdx = cl(s._scrollIdx, 0, maxIdx));
};

export const getOrderedWindows = (s: LayoutState): WindowFrame[] =>
  s._order.map((id) => s._wins.get(id)!).filter(Boolean);

export const getVisibleWinIds = (s: LayoutState, vp: Viewport): number[] => {
  const n = s._order.length;
  if (!n) return [];
  const eff = getEffectiveCols(s, vp);
  const start = cl(s._scrollIdx, 0, Math.max(0, n - eff));
  return s._order.slice(start, start + eff);
};

export const getFocusedWinId = (s: LayoutState): number | null => {
  if (s._focusedId != null && s._wins.has(s._focusedId)) return s._focusedId;
  for (const id of s._order) if (s._wins.get(id)?.focused) return id;
  return s._order[0] ?? null;
};

export function scrollToWindow(s: LayoutState, winId: number, vp: Viewport): boolean {
  const idx = s._order.indexOf(winId);
  if (idx < 0) return false;
  const eff = getEffectiveCols(s, vp);
  const maxIdx = Math.max(0, s._order.length - eff);
  let cur = cl(s._scrollIdx, 0, maxIdx);
  if (idx < cur) cur = idx;
  else if (idx >= cur + eff) cur = idx - eff + 1;
  s._scrollIdx = cl(cur, 0, maxIdx);
  return true;
}

export function focusWindow(s: LayoutState, winId: number, vp: Viewport): boolean {
  if (!s._wins.has(winId)) return false;
  s._focusedId = winId;
  s._wins.forEach((f) => (f.focused = f.winId === winId));
  scrollToWindow(s, winId, vp);
  return true;
}

export function setColumnMode(s: LayoutState, cols: ColumnMode, vp: Viewport): ColumnMode {
  s._cols = cols === 2 ? 2 : 1;
  clampScroll(s, vp);
  if (s._focusedId != null && s._wins.has(s._focusedId)) scrollToWindow(s, s._focusedId, vp);
  return getEffectiveCols(s, vp);
}

export function scrollColumns(s: LayoutState, delta: number, vp: Viewport): boolean {
  const eff = getEffectiveCols(s, vp);
  const maxIdx = Math.max(0, s._order.length - eff);
  const prev = cl(s._scrollIdx, 0, maxIdx);
  const next = cl(prev + Math.trunc(delta), 0, maxIdx);
  s._scrollIdx = next;
  return next !== prev;
}

export function commitLayout(s: LayoutState, msg: LayoutMsg, vp: Viewport): number[] {
  const W = s._wins, ts = msg.tiles;
  s._pts.forEach((_, id) => msg.streams.some((x) => x.id === id) || s._pts.delete(id));

  const present = new Set<number>(), added: number[] = [];
  for (const t of ts) {
    present.add(t.winId);
    const f = W.get(t.winId);
    if (f) {
      f.streamId = t.streamId;
      f.lw = t.lw; f.lh = t.lh; f.scale = t.scale;
      f.title = t.title; f.appId = t.appId; f.parentWinId = t.parentWinId;
      f.focused = t.focused; f.imeActive = t.imeActive;
    } else {
      W.set(t.winId, {
        winId: t.winId, streamId: t.streamId,
        lw: t.lw, lh: t.lh, scale: t.scale,
        title: t.title, appId: t.appId, parentWinId: t.parentWinId,
        focused: t.focused, imeActive: t.imeActive,
      });
      s._order.push(t.winId);
      added.push(t.winId);
    }
  }

  let shiftLeft = 0;
  const nextOrder: number[] = [];
  for (let i = 0; i < s._order.length; i++) {
    const id = s._order[i];
    if (present.has(id)) nextOrder.push(id);
    else {
      W.delete(id);
      if (i < s._scrollIdx) shiftLeft++;
    }
  }
  s._order = nextOrder;
  if (shiftLeft) s._scrollIdx = Math.max(0, s._scrollIdx - shiftLeft);

  if (s._eps.push(msg) > EPOCH_RING_SIZE) s._eps.shift();

  if (added.length) {
    const target = added.findLast((id) => W.get(id)?.focused) ?? added[added.length - 1];
    focusWindow(s, target, vp);
  } else {
    clampScroll(s, vp);
    const srvFoc = ts.find((t) => t.focused)?.winId ?? null;
    if (srvFoc != null) {
      s._focusedId = srvFoc;
    } else if (s._focusedId == null || !W.has(s._focusedId)) {
      const vis = getVisibleWinIds(s, vp);
      const fb = vis[vis.length - 1] ?? s._order[0] ?? null;
      s._focusedId = fb;
      if (fb != null) W.get(fb)!.focused = true;
    } else {
      W.get(s._focusedId)!.focused = true;
    }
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
  if (f) { if (m.title != null) f.title = m.title; if (m.imeActive != null) f.imeActive = m.imeActive; }
  return f ?? null;
};

export const resetLayout = (s: LayoutState): void => {
  s._pts.clear(); s._wins.clear(); s._order.length = s._eps.length = s._scrollIdx = 0; s._focusedId = null;
};
