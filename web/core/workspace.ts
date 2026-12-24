// Aquicast v1.3 unified multi-workspace pure helpers:
// clientId persistence + BroadcastChannel duplicate-tab claim detection,
// workspace launch/hash URL builders, pill visibility, peer viewer counting, and eviction detection.
// Pure logic: zero DOM APIs (storage, window.name, and BroadcastChannel are injected or accessed defensively).

import type { WindowFrame } from './layout.ts';
import {
  DEFAULT_WORKSPACE, DEFAULT_WS_PILLS, isValidClientId, isValidWorkspace,
  MAX_WORKSPACE, MIN_WORKSPACE, randomHex16, type LayoutTile,
} from './proto.ts';

export const CLIENT_ID_STORAGE_KEY = 'aq_cid';
export const SESSION_TOKEN_STORAGE_KEY = 'aq_tok';
export const WIN_CID_PREFIX = 'aq_cid:';
export const CID_CHANNEL_NAME = 'aq_cid_v1';
export const DEFAULT_CID_PROBE_TIMEOUT_MS = 100;

export interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface NameCarrier {
  name?: string;
}

export interface BroadcastChannelLike {
  onmessage: ((ev: { data: any }) => void) | null;
  postMessage(msg: any): void;
  close(): void;
}

export interface ClientIdResolution {
  cid: string;
  wasDuplicate: boolean;
  close: () => void;
}

const getSessionStorage = (storage?: SimpleStorage | null): SimpleStorage | null => {
  if (storage !== undefined) return storage;
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
};

export function readSessionToken(storage?: SimpleStorage | null): string | null {
  const st = getSessionStorage(storage);
  if (!st) return null;
  try {
    const v = (st.getItem(SESSION_TOKEN_STORAGE_KEY) || '').trim();
    return v && !/\s/.test(v) ? v : null;
  } catch { return null; }
}

export function writeSessionToken(tok: string, storage?: SimpleStorage | null): void {
  const st = getSessionStorage(storage);
  if (!st) return;
  const v = (tok || '').trim();
  if (!v || /\s/.test(v)) return;
  try { st.setItem(SESSION_TOKEN_STORAGE_KEY, v); } catch {}
}

export function clearSessionToken(storage?: SimpleStorage | null): void {
  const st = getSessionStorage(storage);
  if (!st) return;
  try {
    if (typeof st.removeItem === 'function') st.removeItem(SESSION_TOKEN_STORAGE_KEY);
    else st.setItem(SESSION_TOKEN_STORAGE_KEY, '');
  } catch {}
}

const resolveEnv = (storage?: SimpleStorage | null, winObj?: NameCarrier | null) => {
  const st = getSessionStorage(storage);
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
  return { st, win, stored, nameCid };
};

const persistCid = (st: SimpleStorage | null | undefined, win: NameCarrier | null | undefined, cid: string) => {
  if (st) {
    try { st.setItem(CLIENT_ID_STORAGE_KEY, cid); } catch {}
  }
  if (win) {
    try { win.name = WIN_CID_PREFIX + cid; } catch {}
  }
};

export function getOrCreateClientId(
  storage?: SimpleStorage | null,
  winObj?: NameCarrier | null,
): string {
  const { st, win, stored, nameCid } = resolveEnv(storage, winObj);
  if (isValidClientId(stored) && nameCid === stored) return stored;
  if (isValidClientId(nameCid)) {
    if (st) {
      try { st.setItem(CLIENT_ID_STORAGE_KEY, nameCid); } catch {}
    }
    return nameCid;
  }
  const cid = randomHex16();
  persistCid(st, win, cid);
  return cid;
}

export async function resolveClientIdWithBroadcast(
  storage?: SimpleStorage | null,
  winObj?: NameCarrier | null,
  createChannel?: ((name: string) => BroadcastChannelLike) | null,
  timeoutMs = DEFAULT_CID_PROBE_TIMEOUT_MS,
): Promise<ClientIdResolution> {
  const { st, win, stored, nameCid } = resolveEnv(storage, winObj);
  const makeCh = createChannel === undefined
    ? (typeof BroadcastChannel === 'function' ? (n: string) => new BroadcastChannel(n) as unknown as BroadcastChannelLike : null)
    : createChannel;

  const openCh = (): BroadcastChannelLike | null => {
    if (!makeCh) return null;
    try { return makeCh(CID_CHANNEL_NAME); } catch { return null; }
  };

  const arm = (ch: BroadcastChannelLike | null, cid: string): ClientIdResolution => {
    if (ch) {
      ch.onmessage = (ev) => {
        const d = ev?.data;
        if (d && d.t === 'probe' && d.cid === cid) {
          try { ch.postMessage({ t: 'in_use', cid }); } catch {}
        }
      };
    }
    return {
      cid,
      wasDuplicate: false,
      close: () => { if (ch) { try { ch.close(); } catch {} } },
    };
  };

  // Same-tab reload OR Chrome "Duplicate Tab" (which clones both sessionStorage and window.name):
  // run a fast BroadcastChannel claim check before reusing `stored`.
  if (isValidClientId(stored) && nameCid === stored) {
    const ch = openCh();
    if (!ch) return { cid: stored, wasDuplicate: false, close: () => {} };
    const inUse = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (hit: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(tm);
        ch.onmessage = null;
        resolve(hit);
      };
      ch.onmessage = (ev) => {
        const d = ev?.data;
        if (d && d.t === 'in_use' && d.cid === stored) finish(true);
      };
      const tm = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      try { ch.postMessage({ t: 'probe', cid: stored }); } catch { finish(false); }
    });
    if (inUse) {
      let fresh = randomHex16();
      if (fresh === stored) fresh = randomHex16();
      persistCid(st, win, fresh);
      const res = arm(ch, fresh);
      res.wasDuplicate = true;
      return res;
    }
    return arm(ch, stored);
  }

  // Cleared/unavailable sessionStorage with valid window.name -> recover without delay.
  if (isValidClientId(nameCid)) {
    if (st) {
      try { st.setItem(CLIENT_ID_STORAGE_KEY, nameCid); } catch {}
    }
    return arm(openCh(), nameCid);
  }

  // Fresh tab or +WS popup (window.name === '') -> mint fresh clientId with 0ms delay.
  const cid = randomHex16();
  persistCid(st, win, cid);
  return arm(openCh(), cid);
}

export function buildWsLaunchUrl(
  origin: string,
  pathname: string,
  token: string,
  ws: 'auto' | number,
  mse = false,
): string {
  const parts: string[] = [];
  if (token) parts.push('token=' + encodeURIComponent(token));
  parts.push('ws=' + ws);
  if (mse) parts.push('mse=1');
  return origin + pathname + '#' + parts.join('&');
}

export function buildWsCleanHash(ws: 'auto' | number | null, mse = false): string {
  const parts: string[] = [];
  if (ws != null) parts.push('ws=' + ws);
  if (mse) parts.push('mse=1');
  return parts.length ? '#' + parts.join('&') : '';
}

export function computeVisibleWorkspaceIds(
  activeWs: number,
  wins: Iterable<Pick<WindowFrame, 'ws'>>,
  wsViewers: readonly number[],
): number[] {
  const s = new Set<number>();
  for (let k = MIN_WORKSPACE; k <= DEFAULT_WS_PILLS; k++) s.add(k);
  if (isValidWorkspace(activeWs)) s.add(activeWs);
  for (const w of wins) s.add(isValidWorkspace(w.ws) ? w.ws : DEFAULT_WORKSPACE);
  for (const v of wsViewers) if (isValidWorkspace(v)) s.add(v);
  return [...s].sort((a, b) => a - b);
}

export function countPeerViewers(
  ws: number,
  activeWs: number,
  wsViewers: readonly number[],
): number {
  let n = 0;
  for (const v of wsViewers) if (v === ws) n++;
  if (ws === activeWs) n--;
  return n > 0 ? n : 0;
}

export function countWindowsInWs(
  ws: number,
  wins: Iterable<Pick<WindowFrame, 'ws'>>,
): number {
  let n = 0;
  for (const w of wins) if ((isValidWorkspace(w.ws) ? w.ws : DEFAULT_WORKSPACE) === ws) n++;
  return n;
}

export function pickNextFreeWorkspace(
  activeWs: number,
  wins: Iterable<Pick<WindowFrame, 'ws'>>,
  wsViewers: readonly number[],
): number {
  const occ = new Set<number>();
  for (const w of wins) occ.add(isValidWorkspace(w.ws) ? w.ws : DEFAULT_WORKSPACE);
  const viewed = new Set<number>();
  for (const v of wsViewers) if (isValidWorkspace(v)) viewed.add(v);

  for (let k = MIN_WORKSPACE; k <= MAX_WORKSPACE; k++) {
    if (k !== activeWs && !occ.has(k) && !viewed.has(k)) return k;
  }
  for (let k = MIN_WORKSPACE; k <= MAX_WORKSPACE; k++) {
    if (k !== activeWs && !viewed.has(k)) return k;
  }
  for (let k = MIN_WORKSPACE; k <= MAX_WORKSPACE; k++) {
    if (k !== activeWs) return k;
  }
  return DEFAULT_WORKSPACE;
}

export const isTileEvicted = (tile: Pick<LayoutTile, 'streamId' | 'w' | 'h'> | null | undefined): boolean =>
  !!tile && (tile.streamId === 0 || tile.w < 1 || tile.h < 1);
