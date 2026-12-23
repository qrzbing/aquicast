// Atomic layout snapshot ring (8 epochs), per-stream ptsUs->epoch ring (16 entries),
// stream/window diffing, and floating multi-window geometry/z-order state.
// Pure logic: zero DOM or browser APIs.

import type { LayoutMsg, LayoutStream, LayoutTile, WinCtrlMsg, WinMetaMsg } from './proto.ts';

export const EPOCH_RING_SIZE = 8, PTS_RING_SIZE = 16, RESIZE_DEBOUNCE_MS = 200;
export const TITLEBAR_H = 24, MIN_WIN_W = 240, MIN_WIN_H = 160;

export interface Viewport { w: number; h: number; }
export interface WindowFrame {
  winId: number; x: number; y: number; w: number; h: number; z: number;
  lw: number; lh: number; scale: number; title: string; appId: string;
  focused: boolean; imeActive: boolean;
}
export interface LayoutDiff {
  addedStreams: LayoutStream[]; updatedStreams: LayoutStream[]; removedStreams: number[];
  addedWindows: LayoutTile[]; updatedWindows: LayoutTile[]; removedWindows: number[];
}
export interface TimerApi { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: any) => void; }

export interface LayoutState {
  _eps: LayoutMsg[];
  _pts: Map<number, [number, number][]>;
  _wins: Map<number, WindowFrame>;
  _rTm: Map<number, unknown>;
  _topZ: number;
  _casc: number;
  _tm: TimerApi;
}

const M = Math, max = M.max, cl = (v: number, lo: number, hi: number) => max(lo, M.min(hi, v)), mp = <K, V>() => new Map<K, V>();
const vals = (s: LayoutState) => [...s._wins.values()], last = (s: LayoutState) => s._eps.at(-1);
const clr = (s: LayoutState, id: number) => (s._tm.clearTimeout(s._rTm.get(id)), s._rTm.delete(id));

export const createLayoutState = (tm: TimerApi = globalThis): LayoutState => ({
  _eps: [], _pts: mp(), _wins: mp(), _rTm: mp(), _topZ: 0, _casc: 0, _tm: tm,
});

export const getLatestLayout = (s: LayoutState): LayoutMsg | null => last(s) ?? null;
export const getExactEpoch = (s: LayoutState, ep: number): LayoutMsg | null => s._eps.findLast((e) => e.epoch === ep) ?? null;
export const resolveEpoch = (s: LayoutState, ep: number): LayoutMsg | null => getExactEpoch(s, ep) ?? getLatestLayout(s);
export const lookupLayoutEpoch = (s: LayoutState, sid: number, ptsUs: number): number | null =>
  s._pts.get(sid)?.findLast((x) => x[0] === ptsUs)?.[1] ?? null;

export function recordFramePts(s: LayoutState, sid: number, ptsUs: number, ep: number): void {
  let a = s._pts.get(sid);
  if (!a) s._pts.set(sid, (a = []));
  if (a.push([ptsUs, ep]) > 16) a.shift();
}

export function resolveLayoutForFrame(s: LayoutState, sid: number, ptsUs: number): LayoutMsg | null {
  const ep = s._pts.get(sid)?.findLast((x) => x[0] === ptsUs)?.[1];
  return (ep != null && s._eps.findLast((e) => e.epoch === ep)) || last(s) || null;
}

function placeOne(f: WindowFrame, vp: Viewport, i: number, single: boolean): WindowFrame {
  const d = 16 + (i % 6) * 28, vw = vp.w | 0, vh = vp.h | 0;
  if (single || vw < 720) f.x = f.y = 0, f.w = vw, f.h = vh;
  else {
    f.w = cl(f.lw || vw, 240, (vw * 0.8) | 0);
    f.h = cl((f.lh || vh) + 24, 160, (vh * 0.84) | 0);
    f.x = cl(d, 0, vw - f.w); f.y = cl(d, 0, vh - f.h);
  }
  return f;
}

export const getWindows = (s: LayoutState): WindowFrame[] => vals(s).sort((a, b) => a.z - b.z);
export const getTile = (s: LayoutState, id: number): LayoutTile | undefined => last(s)?.tiles.find((t) => t.winId === id);

export function arrangeWindows(s: LayoutState, vp: Viewport, tile: boolean): void {
  const l = vals(s), n = l.length;
  if (!tile || n < 2 || vp.w < 720) return l.forEach((f, i) => placeOne(f, vp, i, n < 2));
  const c = M.ceil(M.sqrt(n)), cw = (vp.w / c) | 0, ch = (vp.h / M.ceil(n / c)) | 0;
  l.forEach((f, i) => { f.x = (i % c) * cw; f.y = ((i / c) | 0) * ch; f.w = max(240, cw); f.h = max(160, ch); });
}

export function commitLayout(s: LayoutState, msg: LayoutMsg, vp: Viewport): void {
  const W = s._wins, prevN = W.size, ts = msg.tiles;
  s._pts.forEach((_, id) => msg.streams.some((x) => x.id === id) || s._pts.delete(id));
  for (const t of ts) {
    const f = W.get(t.winId);
    if (f) Object.assign(f, t, { x: f.x, y: f.y, w: f.w, h: f.h, z: f.z });
    else W.set(t.winId, placeOne({ ...t, z: ++s._topZ } as WindowFrame, vp, s._casc++, ts.length < 2));
  }
  W.forEach((_, id) => ts.some((x) => x.winId === id) || (W.delete(id), clr(s, id)));
  if (s._eps.push(msg) > 8) s._eps.shift();
  if (prevN && W.size && (W.size === 1) !== (prevN === 1)) arrangeWindows(s, vp, false);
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

export const getFocusedWinId = (s: LayoutState): number | null =>
  vals(s).sort((a, b) => +b.focused - +a.focused || b.z - a.z)[0]?.winId ?? null;

export const focusWindow = (s: LayoutState, id: number): boolean => {
  const t = s._wins.get(id);
  if (!t) return false;
  s._wins.forEach((f) => (f.focused = f.winId === id));
  return t.z = ++s._topZ, true;
};

export const moveWindow = (s: LayoutState, id: number, x: number, y: number, vp: Viewport): WindowFrame | null => {
  const f = s._wins.get(id);
  if (f) f.x = cl(x | 0, 80 - f.w, vp.w - 80), f.y = cl(y | 0, 0, vp.h - 24);
  return f ?? null;
};

export function resizeWindow(
  s: LayoutState, winId: number, w: number, h: number, scale: number,
  onCommit: (m: WinCtrlMsg) => void, ms = 200,
): WindowFrame | null {
  const f = s._wins.get(winId);
  if (!f) return null;
  f.w = max(240, w | 0); f.h = max(160, h | 0);
  clr(s, winId);
  s._rTm.set(winId, s._tm.setTimeout(() => {
    s._rTm.delete(winId);
    if (s._wins.has(winId)) onCommit({ t: 'win_ctrl', winId, op: 'resize', w: f.w, h: max(64, f.h - 24), scale });
  }, ms));
  return f;
}

export const resetLayout = (s: LayoutState): void => {
  s._rTm.forEach((_, id) => clr(s, id));
  s._pts.clear(); s._wins.clear(); s._eps.length = s._topZ = s._casc = 0;
};
