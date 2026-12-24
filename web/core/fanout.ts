// Aquicast v1.2 VR 1-to-N multi-window fan-out state machine.
// Pure logic: zero DOM or browser APIs (sessionStorage is injected or accessed defensively).

import { getLatestLayout, getTile, type LayoutState, type WindowFrame } from './layout.ts';
import { isValidClientId, randomHex16, type ClientMode, type LayoutMsg, type LayoutTile } from './proto.ts';

export const CLIENT_ID_STORAGE_KEY = 'aq_cid';
export const WIN_CID_PREFIX = 'aq_cid:';
export const MAX_PARENT_DEPTH = 16;

export type FanoutTarget = 'auto' | number | null;
export type WindowStatus = 'workspace' | 'loading' | 'active' | 'pick' | 'closed';

export interface FanoutState {
  mode: ClientMode;
  launchTarget: FanoutTarget;
  pinnedWinId: number | null;
  modalStack: number[];
  status: WindowStatus;
  evicted: boolean;
  awaitLaunch: boolean;
}

export interface FanoutLayoutResult {
  activeWinId: number | null;
  claimWinId: number | null;
  focusWinId: number | null;
  viewportChanged: boolean;
  evicted: boolean;
  modalParentTitle: string | null;
}

export interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface NameCarrier {
  name?: string;
}

export function getOrCreateClientId(
  storage?: SimpleStorage | null,
  winObj?: NameCarrier | null,
): string {
  let st = storage;
  if (st === undefined) {
    try { st = typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { st = null; }
  }
  let win = winObj;
  if (win === undefined) {
    try { win = typeof globalThis !== 'undefined' && 'window' in globalThis ? (globalThis as any).window : null; } catch { win = null; }
  }

  let stored = '';
  if (st) {
    try { stored = st.getItem(CLIENT_ID_STORAGE_KEY) || ''; } catch {}
  }

  let rawName = '';
  if (win) {
    try { rawName = typeof win.name === 'string' ? win.name : ''; } catch {}
  }
  const nameCid = rawName.startsWith(WIN_CID_PREFIX) ? rawName.slice(WIN_CID_PREFIX.length) : '';

  if (isValidClientId(stored) && nameCid === stored) return stored;

  if (isValidClientId(nameCid)) {
    if (st) {
      try { st.setItem(CLIENT_ID_STORAGE_KEY, nameCid); } catch {}
    }
    return nameCid;
  }

  const cid = randomHex16();
  if (st) {
    try { st.setItem(CLIENT_ID_STORAGE_KEY, cid); } catch {}
  }
  if (win) {
    try { win.name = WIN_CID_PREFIX + cid; } catch {}
  }
  return cid;
}

export function buildWindowLaunchUrl(
  origin: string,
  pathname: string,
  token: string,
  win: 'auto' | number,
  mse = false,
): string {
  const parts: string[] = [];
  if (token) parts.push('token=' + encodeURIComponent(token));
  parts.push('win=' + win);
  if (mse) parts.push('mse=1');
  return origin + pathname + '#' + parts.join('&');
}

export function buildCleanHash(win: 'auto' | number | null, mse = false): string {
  const parts: string[] = [];
  if (win != null) parts.push('win=' + win);
  if (mse) parts.push('mse=1');
  return parts.length ? '#' + parts.join('&') : '';
}

export function getAncestorDepth(
  wins: ReadonlyMap<number, Pick<WindowFrame, 'parentWinId'>>,
  candidateId: number,
  ancestorId: number,
): number {
  if (candidateId === ancestorId || candidateId <= 0 || ancestorId <= 0) return -1;
  const seen = new Set<number>([candidateId]);
  let cur = wins.get(candidateId)?.parentWinId ?? 0;
  for (let depth = 1; depth <= MAX_PARENT_DEPTH && cur > 0; depth++) {
    if (cur === ancestorId) return depth;
    if (seen.has(cur)) return -1;
    seen.add(cur);
    cur = wins.get(cur)?.parentWinId ?? 0;
  }
  return -1;
}

export const isDescendantOf = (
  wins: ReadonlyMap<number, Pick<WindowFrame, 'parentWinId'>>,
  candidateId: number,
  ancestorId: number,
): boolean => getAncestorDepth(wins, candidateId, ancestorId) > 0;

export const isTileEvicted = (tile: Pick<LayoutTile, 'streamId' | 'w' | 'h'> | null | undefined): boolean =>
  !!tile && (tile.streamId === 0 || tile.w < 1 || tile.h < 1);

export function createFanoutState(target: FanoutTarget = null): FanoutState {
  if (target === 'auto') {
    return {
      mode: 'window', launchTarget: 'auto', pinnedWinId: null, modalStack: [],
      status: 'loading', evicted: false, awaitLaunch: false,
    };
  }
  if (typeof target === 'number' && Number.isSafeInteger(target) && target > 0) {
    return {
      mode: 'window', launchTarget: target, pinnedWinId: target, modalStack: [],
      status: 'loading', evicted: false, awaitLaunch: false,
    };
  }
  return {
    mode: 'workspace', launchTarget: null, pinnedWinId: null, modalStack: [],
    status: 'workspace', evicted: false, awaitLaunch: false,
  };
}

export const getFanoutActiveWinId = (s: FanoutState): number | null =>
  s.mode === 'window' && s.status === 'active'
    ? (s.modalStack.length ? s.modalStack[s.modalStack.length - 1] : s.pinnedWinId)
    : null;

export const getFanoutVisibleWinIds = (s: FanoutState): number[] => {
  if (s.mode !== 'window') return [];
  const active = getFanoutActiveWinId(s);
  if (active != null) return [active];
  if (s.status === 'loading' && s.pinnedWinId != null && s.pinnedWinId > 0) return [s.pinnedWinId];
  return [];
};

export const getFanoutPinHint = (s: FanoutState): number | undefined =>
  s.mode === 'window' && s.pinnedWinId != null && s.pinnedWinId > 0 ? s.pinnedWinId : undefined;

export function getModalParentTitle(
  s: FanoutState,
  wins: ReadonlyMap<number, Pick<WindowFrame, 'title' | 'appId'>>,
): string | null {
  if (s.mode !== 'window' || s.status !== 'active' || !s.modalStack.length || s.pinnedWinId == null) return null;
  const p = wins.get(s.pinnedWinId);
  return p ? (p.title || p.appId || '#' + s.pinnedWinId) : '#' + s.pinnedWinId;
}

const emptyResult = (viewportChanged = false): FanoutLayoutResult => ({
  activeWinId: null, claimWinId: null, focusWinId: null, viewportChanged, evicted: false, modalParentTitle: null,
});

export function fanoutOnLayout(
  s: FanoutState,
  lay: LayoutState,
  msg: LayoutMsg,
  added: readonly number[],
): FanoutLayoutResult {
  if (s.mode === 'workspace') {
    s.status = 'workspace'; s.evicted = false; s.modalStack = []; s.awaitLaunch = false;
    return emptyResult(false);
  }

  const prevActive = getFanoutActiveWinId(s);
  const wasLoading = s.status === 'loading';
  const tileOf = (id: number) => msg.tiles.find((t) => t.winId === id);
  const addedSet = new Set(added);
  const prevMsg = lay._eps.length >= 2 ? lay._eps[lay._eps.length - 2] : null;
  let prevTilesMap: Map<number, Pick<WindowFrame, 'parentWinId'>> | null = null;
  if (prevMsg) {
    prevTilesMap = new Map();
    for (const pt of prevMsg.tiles) prevTilesMap.set(pt.winId, pt);
  }

  const pushNewDescendants = (pId: number, includeReparented: boolean) => {
    const found: [number, number][] = [];
    for (const t of msg.tiles) {
      const cid = t.winId;
      if (cid === pId || s.modalStack.includes(cid)) continue;
      const depth = getAncestorDepth(lay._wins, cid, pId);
      if (depth <= 0) continue;
      if (addedSet.has(cid) || (includeReparented && prevTilesMap !== null && !isDescendantOf(prevTilesMap, cid, pId))) {
        found.push([cid, depth]);
      }
    }
    found.sort((a, b) => a[1] - b[1]);
    for (const [cid] of found) s.modalStack.push(cid);
  };

  const bindClaim = (chosenId: number): FanoutLayoutResult => {
    s.pinnedWinId = chosenId;
    s.modalStack = [];
    s.status = 'active';
    s.awaitLaunch = false;
    pushNewDescendants(chosenId, false);
    const activeWinId = s.modalStack.length ? s.modalStack[s.modalStack.length - 1] : chosenId;
    s.evicted = isTileEvicted(tileOf(activeWinId));
    return {
      activeWinId, claimWinId: chosenId, focusWinId: activeWinId,
      viewportChanged: true, evicted: s.evicted, modalParentTitle: getModalParentTitle(s, lay._wins),
    };
  };

  // Explicit app launch from this window-mode tab claims the newly opened unclaimed top-level window.
  if (s.awaitLaunch && added.length) {
    const chosen = added.find((id) => {
      const t = tileOf(id);
      if (!t || t.claimed === true) return false;
      return s.pinnedWinId == null || s.status !== 'active' || !isDescendantOf(lay._wins, id, s.pinnedWinId);
    });
    if (chosen != null) return bindClaim(chosen);
  }

  // win=auto unbound state (initial load or waiting in 'pick' panel)
  if (s.pinnedWinId == null) {
    if (wasLoading) {
      const firstUnclaimed = msg.tiles.find((t) => t.claimed !== true);
      if (firstUnclaimed) return bindClaim(firstUnclaimed.winId);
      s.status = 'pick'; s.evicted = false; s.modalStack = [];
      return emptyResult(prevActive != null);
    }
    // Already in 'pick': auto-claim newly added unclaimed window (e.g. launched app).
    const addedUnclaimed = added.find((id) => {
      const t = tileOf(id);
      return !!t && t.claimed !== true;
    });
    if (addedUnclaimed != null) return bindClaim(addedUnclaimed);
    s.status = 'pick'; s.evicted = false; s.modalStack = [];
    return emptyResult(false);
  }

  const pId = s.pinnedWinId;
  if (s.status === 'closed') {
    s.evicted = false; s.modalStack = [];
    return emptyResult(false);
  }

  if (!lay._wins.has(pId)) {
    s.modalStack = []; s.status = 'closed'; s.evicted = false;
    return emptyResult(prevActive != null || wasLoading);
  }

  s.status = 'active';
  s.modalStack = s.modalStack.filter((id) => id !== pId && lay._wins.has(id));
  pushNewDescendants(pId, true);

  const activeWinId = s.modalStack.length ? s.modalStack[s.modalStack.length - 1] : pId;
  s.evicted = isTileEvicted(tileOf(activeWinId));
  const changed = activeWinId !== prevActive;
  return {
    activeWinId,
    claimWinId: null,
    focusWinId: changed || wasLoading ? activeWinId : null,
    viewportChanged: changed || wasLoading,
    evicted: s.evicted,
    modalParentTitle: getModalParentTitle(s, lay._wins),
  };
}

export function fanoutPinWindow(s: FanoutState, winId: number, lay: LayoutState): FanoutLayoutResult {
  s.mode = 'window';
  s.launchTarget = winId;
  s.pinnedWinId = winId;
  s.modalStack = [];
  s.awaitLaunch = false;
  if (lay._wins.has(winId)) {
    s.status = 'active';
    const tile = getTile(lay, winId);
    s.evicted = tile ? isTileEvicted(tile) : lay._wins.get(winId)!.streamId === 0;
    return {
      activeWinId: winId, claimWinId: null, focusWinId: winId,
      viewportChanged: true, evicted: s.evicted, modalParentTitle: null,
    };
  }
  if (!getLatestLayout(lay)) {
    s.status = 'loading'; s.evicted = false;
    return emptyResult(true);
  }
  s.status = 'closed'; s.evicted = false;
  return emptyResult(true);
}

export function fanoutSetAuto(s: FanoutState, lay: LayoutState): FanoutLayoutResult {
  s.mode = 'window';
  s.launchTarget = 'auto';
  s.pinnedWinId = null;
  s.modalStack = [];
  s.awaitLaunch = false;
  s.evicted = false;
  s.status = 'loading';
  const latest = getLatestLayout(lay);
  return latest ? fanoutOnLayout(s, lay, latest, []) : emptyResult(true);
}

export function fanoutSetWorkspace(s: FanoutState): void {
  s.mode = 'workspace';
  s.launchTarget = null;
  s.pinnedWinId = null;
  s.modalStack = [];
  s.status = 'workspace';
  s.evicted = false;
  s.awaitLaunch = false;
}

export function fanoutOnDisconnect(s: FanoutState): void {
  s.modalStack = [];
  s.evicted = false;
  s.awaitLaunch = false;
  if (s.mode === 'window') s.status = 'loading';
}

export function fanoutMarkAwaitLaunch(s: FanoutState, waiting: boolean): void {
  s.awaitLaunch = s.mode === 'window' && waiting;
}
