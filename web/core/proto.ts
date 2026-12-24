// Aquicast v1 wire protocol codec, validators, UV-inset math, and origin/token helpers.
// Pure logic: zero DOM or browser APIs.

export const PROTOCOL_VERSION = 1, VIDEO_HEADER_SIZE = 24;
export const FRAME_CONFIG = 1, FRAME_KEY = 2, FRAME_DELTA = 3;
export const FLAG_DISCONTINUITY = 1, FLAG_CONFIG_INLINE = 2;
const K = 1024, M = K * K;
export const MAX_CTRL_BYTES = 65536, MAX_CLIPBOARD_BYTES = 262144;
export const MAX_DROP_FILE_BYTES = 128 * M;
export const MAX_DROP_BATCH_BYTES = 256 * M;
export const MAX_DROP_FILES = 16;
export const MAX_CLIP_IMAGE_BYTES = 16 * M;
export const WS_CLOSE_AUTH_FAILED = 4001, WS_CLOSE_PROTO_MISMATCH = 4002, WS_CLOSE_SUPERSEDED = 4003, WS_CLOSE_MAX_CLIENTS = 4004;
export const MIN_WORKSPACE = 1, MAX_WORKSPACE = 9, DEFAULT_WORKSPACE = 1, DEFAULT_WS_PILLS = 4;
export const BASELINE_PROFILE = 'atlas-h264';
export type ClientMode = 'workspace' | 'window';
export interface LaunchFragment {
  token: string | null;
  ws: 'auto' | number | null;
  win: 'auto' | number | null;
  cleanHash: string;
}

export interface VideoHeader {
  type: number; flags: number; streamId: number; seq: number;
  layoutEpoch: number; encLatUs: number; ptsUs: number;
}
export interface VideoPacket { header: VideoHeader; payload: Uint8Array; }
export interface UvRect { u0: number; v0: number; u1: number; v1: number; }
export interface LayoutStream { id: number; codec: string; w: number; h: number; fps: number; }
export interface LayoutTile {
  winId: number; streamId: number; x: number; y: number; w: number; h: number;
  lw: number; lh: number; scale: number; title: string; appId: string;
  parentWinId: number; focused: boolean; imeActive: boolean; ptrLocked?: boolean; claimed?: boolean; ws?: number;
}
export interface PongStats { submitted: number; encoded: number; dropped: number; encLatUs: number; }
export interface LauncherApp { instId: string; instName: string; appKey: string; name: string; }
export interface ClientHelloMsg {
  t: 'client_hello'; v: number; auth: string; profiles: string[];
  maxStreams: number; maxTexSize: number; maxFps: number;
  vw?: number; vh?: number; dpr?: number;
  clientId?: string; mode?: ClientMode; pinWinId?: number; ws?: number;
}
export interface ServerHelloMsg { t: 'server_hello'; v: number; profile: string; emitter: string; features: string[]; ws?: number; }
export interface ErrorMsg { t: 'error'; code: number; msg: string; }
export interface LayoutMsg { t: 'layout'; epoch: number; gutter: number; streams: LayoutStream[]; tiles: LayoutTile[]; wsViewers?: number[]; }
export interface WinMetaMsg { t: 'win_meta'; winId: number; title?: string; imeActive?: boolean; ptrLocked?: boolean; }
export interface WinCtrlMsg { t: 'win_ctrl'; winId: number; op: 'resize' | 'focus' | 'close' | 'ptr_lock' | 'move_ws'; w?: number; h?: number; scale?: number; focused?: boolean; ptrLocked?: boolean; ws?: number; }
export interface KeyframeReqMsg { t: 'keyframe_req'; streamId: number; reason: string; }
export type PointerOp = 'move' | 'down' | 'up' | 'leave' | 'rel' | 'touch_down' | 'touch_move' | 'touch_up';
export interface PointerMsg { t: 'pointer'; winId: number; op: PointerOp; x?: number; y?: number; dx?: number; dy?: number; btn?: number; id?: number; src?: 'mouse' | 'touch' | 'ray'; ts: number; }
export interface WheelMsg { t: 'wheel'; winId: number; x: number; y: number; dx: number; dy: number; discrete: boolean; ts: number; }
export interface KeyMsg { t: 'key'; winId: number; code: number; down: boolean; mods: number; locked: number; ts: number; }
export interface ImeMsg { t: 'ime'; winId: number; commit: string; preedit: string; cursor: number; delBefore: number; delAfter: number; }
export interface ClipboardMsg { t: 'clipboard'; text: string; seq: number; }
export interface ClipboardImgMsg { t: 'clipboard_img'; seq: number; mime: string; size: number; }
export interface PingMsg { t: 'ping'; t0: number; }
export interface PongMsg { t: 'pong'; t0: number; serverUs?: number; stats?: PongStats; }
export interface ViewportMsg { t: 'viewport'; w: number; h: number; dpr: number; cols: 1 | 2; visible: number[]; mode?: ClientMode; ws?: number; }
export interface AppListReqMsg { t: 'app_list_req'; }
export interface AppListMsg { t: 'app_list'; enabled: boolean; reason?: string; apps: LauncherApp[]; }
export interface AppLaunchMsg { t: 'app_launch'; instId: string; appKey: string; ws?: number; }
export interface AppLaunchAckMsg { t: 'app_launch_ack'; instId: string; appKey: string; ok: boolean; msg: string; }
export type ControlMessage =
  | ClientHelloMsg | ServerHelloMsg | ErrorMsg | LayoutMsg | WinMetaMsg | WinCtrlMsg
  | KeyframeReqMsg | PointerMsg | WheelMsg | KeyMsg | ImeMsg | ClipboardMsg | ClipboardImgMsg | PingMsg | PongMsg
  | ViewportMsg | AppListReqMsg | AppListMsg | AppLaunchMsg | AppLaunchAckMsg;

export function encodeVideoHeader(h: VideoHeader): Uint8Array {
  const out = new Uint8Array(24), dv = new DataView(out.buffer);
  dv.setUint8(0, h.type); dv.setUint8(1, h.flags); dv.setUint16(2, h.streamId);
  dv.setUint32(4, h.seq); dv.setUint32(8, h.layoutEpoch); dv.setUint32(12, h.encLatUs);
  dv.setBigUint64(16, BigInt(h.ptsUs));
  return out;
}

export function decodeVideoPacket(data: ArrayBuffer | Uint8Array): VideoPacket | null {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (b.length < 24) return null;
  const dv = new DataView(b.buffer, b.byteOffset, 24), type = dv.getUint8(0), streamId = dv.getUint16(2);
  const u = (o: number) => dv.getUint32(o);
  return type < 1 || type > 3 || !streamId ? null : {
    header: { type, flags: dv.getUint8(1), streamId, seq: u(4), layoutEpoch: u(8), encLatUs: u(12), ptsUs: Number(dv.getBigUint64(16)) },
    payload: b.subarray(24),
  };
}

export const decodeVideoHeader = (data: ArrayBuffer | Uint8Array): VideoHeader | null =>
  decodeVideoPacket(data)?.header ?? null;

export const uvInset = (texW: number, texH: number, x: number, y: number, w: number, h: number): UvRect => ({
  u0: (x + 0.5) / texW, v0: (y + 0.5) / texH, u1: (x + w - 0.5) / texW, v1: (y + h - 0.5) / texH,
});

export function parseTokenFragment(hash: string): string | null {
  const m = /(?:^|[#&])token=([^&#\s]+)/.exec(hash);
  try {
    const v = m && decodeURIComponent(m[1]).trim();
    return v && !/\s/.test(v) ? v : null;
  } catch { return null; }
}

export const isValidClientId = (s: string): boolean => typeof s === 'string' && /^[0-9a-f]{16,32}$/.test(s);
export const isValidWorkspace = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= MIN_WORKSPACE && n <= MAX_WORKSPACE;
const isClientWs = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_WORKSPACE;

export function parseLaunchFragment(hash: string): LaunchFragment {
  let token: string | null = null, ws: 'auto' | number | null = null, win: 'auto' | number | null = null, mse = false;
  const raw = (hash || '').replace(/^#/, '');
  for (const part of raw.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq), vRaw = part.slice(eq + 1);
    if (k === 'token') {
      try {
        const v = decodeURIComponent(vRaw).trim();
        if (v && !/\s/.test(v)) token = v;
      } catch {}
    } else if (k === 'ws') {
      try {
        const v = decodeURIComponent(vRaw).trim().toLowerCase();
        if (v === 'auto') ws = 'auto';
        else if (/^[1-9]$/.test(v)) ws = Number(v);
      } catch {}
    } else if (k === 'win') {
      try {
        const v = decodeURIComponent(vRaw).trim().toLowerCase();
        if (v === 'auto') win = 'auto';
        else if (/^[1-9]\d*$/.test(v)) {
          const n = Number(v);
          if (Number.isSafeInteger(n) && n > 0) win = n;
        }
      } catch {}
    } else if (k === 'mse' && vRaw === '1') {
      mse = true;
    }
  }
  const kept: string[] = [];
  if (ws != null) kept.push('ws=' + ws);
  if (mse) kept.push('mse=1');
  return { token, ws, win, cleanHash: kept.length ? '#' + kept.join('&') : '' };
}

export function isAllowedCastWsOrigin(
  origin: string | readonly string[] | null | undefined, host: string, allowProxy = false,
): boolean {
  const h = host.trim().toLowerCase();
  if (!h || /[\s/?#@]/.test(h)) return false;
  if (origin == null) return true;
  if (Array.isArray(origin)) {
    if (!origin.length) return true;
    if (origin.length > 1) return false;
    origin = origin[0];
  }
  const o = (origin as string).trim().toLowerCase();
  if (!o || o === 'null') return false;
  const m = /^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(h);
  return m && +m[2] <= 65535 ? o === `http://${h}` || o === `https://${h}` : allowProxy && o === `https://${h}`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// Lightweight inbound parser for the web client bundle (forward-compatible: ignores unknown fields).
export function parseServerMessage(json: string): ControlMessage | null {
  try {
    const m = JSON.parse(json);
    if (!isObj(m) || typeof m.t !== 'string') return null;
    if (m.t === 'layout' && (!Array.isArray(m.streams) || !Array.isArray(m.tiles))) return null;
    if (m.t === 'app_list' && !Array.isArray(m.apps)) return null;
    if (m.t === 'clipboard_img' && (!isNum(m.seq) || m.seq <= 0 || typeof m.mime !== 'string' || !m.mime || !isNum(m.size) || m.size <= 0)) return null;
    return m as unknown as ControlMessage;
  } catch { return null; }
}

// Strict validator covering all v1.0 + v1.1 control message types (tree-shaken out of web bundle).
function hasShape(o: unknown, spec: string): boolean {
  if (!isObj(o)) return false;
  if (!spec) return true;
  for (const tok of spec.split(' ')) {
    const v = o[tok.slice(0, -2)], k = tok.at(-1);
    if (k === 'n' ? !isNum(v)
      : k === 's' ? typeof v !== 'string'
      : k === 'b' ? typeof v !== 'boolean'
      : k === 'N' ? !(Array.isArray(v) && v.every(isNum))
      : !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) return false;
  }
  return true;
}

const STREAM_SPEC = 'id:n codec:s w:n h:n fps:n';
const TILE_SPEC = 'winId:n streamId:n x:n y:n w:n h:n lw:n lh:n scale:n title:s appId:s parentWinId:n focused:b imeActive:b';
const APP_SPEC = 'instId:s instName:s appKey:s name:s';
const ALL_SPECS: Record<string, string> = {
  client_hello: 'v:n auth:s profiles:S maxStreams:n maxTexSize:n maxFps:n',
  server_hello: 'v:n profile:s emitter:s features:S',
  error: 'code:n msg:s',
  layout: 'epoch:n gutter:n',
  win_meta: 'winId:n',
  win_ctrl: 'winId:n op:s',
  keyframe_req: 'streamId:n reason:s',
  pointer: 'winId:n op:s ts:n',
  wheel: 'winId:n x:n y:n dx:n dy:n discrete:b ts:n',
  key: 'winId:n code:n down:b mods:n locked:n ts:n',
  ime: 'winId:n commit:s preedit:s cursor:n delBefore:n delAfter:n',
  clipboard: 'text:s seq:n',
  clipboard_img: 'seq:n mime:s size:n',
  ping: 't0:n',
  pong: 't0:n',
  viewport: 'w:n h:n dpr:n cols:n visible:N',
  app_list_req: '',
  app_list: 'enabled:b',
  app_launch: 'instId:s appKey:s',
  app_launch_ack: 'instId:s appKey:s ok:b msg:s',
};

const isMode = (v: unknown) => v === 'workspace' || v === 'window';

export function validateControlMessage(raw: unknown): ControlMessage | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  const spec = ALL_SPECS[raw.t];
  if (spec === undefined || !hasShape(raw, spec)) return null;
  if (raw.t === 'client_hello' && (
    (raw.vw !== undefined && (!isNum(raw.vw) || raw.vw < 0)) ||
    (raw.vh !== undefined && (!isNum(raw.vh) || raw.vh < 0)) ||
    (raw.dpr !== undefined && (!isNum(raw.dpr) || raw.dpr <= 0)) ||
    (raw.clientId !== undefined && typeof raw.clientId !== 'string') ||
    (raw.mode !== undefined && !isMode(raw.mode)) ||
    (raw.pinWinId !== undefined && (!isNum(raw.pinWinId) || raw.pinWinId < 0)) ||
    (raw.ws !== undefined && !isClientWs(raw.ws))
  )) return null;
  if (raw.t === 'server_hello' && raw.ws !== undefined && !isValidWorkspace(raw.ws)) return null;
  if (raw.t === 'viewport' && (
    (raw.w as number) < 0 || (raw.h as number) < 0 || (raw.dpr as number) <= 0 ||
    (raw.cols !== 1 && raw.cols !== 2) ||
    (raw.mode !== undefined && !isMode(raw.mode)) ||
    (raw.ws !== undefined && !isValidWorkspace(raw.ws))
  )) return null;
  if (raw.t === 'layout' && (
    !Array.isArray(raw.streams) || !Array.isArray(raw.tiles) ||
    (raw.wsViewers !== undefined && !(Array.isArray(raw.wsViewers) && raw.wsViewers.every(isValidWorkspace))) ||
    !raw.streams.every((s) => hasShape(s, STREAM_SPEC) && (s as any).id > 0) ||
    !raw.tiles.every((t) =>
      hasShape(t, TILE_SPEC) && (t as any).streamId >= 0 &&
      ((t as any).ptrLocked === undefined || typeof (t as any).ptrLocked === 'boolean') &&
      ((t as any).claimed === undefined || typeof (t as any).claimed === 'boolean') &&
      ((t as any).ws === undefined || isValidWorkspace((t as any).ws)))
  )) return null;
  if (raw.t === 'app_list' && (
    (raw.reason !== undefined && typeof raw.reason !== 'string') ||
    !Array.isArray(raw.apps) || !raw.apps.every((a) => hasShape(a, APP_SPEC))
  )) return null;
  if (raw.t === 'app_launch' && raw.ws !== undefined && !isValidWorkspace(raw.ws)) return null;
  if (raw.t === 'win_meta' && (
    (raw.title !== undefined && typeof raw.title !== 'string') ||
    (raw.imeActive !== undefined && typeof raw.imeActive !== 'boolean') ||
    (raw.ptrLocked !== undefined && typeof raw.ptrLocked !== 'boolean')
  )) return null;
  if (raw.t === 'win_ctrl' && (
    !/^(resize|focus|close|ptr_lock|move_ws)$/.test(raw.op as string) ||
    (raw.ptrLocked !== undefined && typeof raw.ptrLocked !== 'boolean') ||
    (raw.ws !== undefined && !isValidWorkspace(raw.ws)) ||
    (raw.op === 'move_ws' && !isValidWorkspace(raw.ws))
  )) return null;
  if (raw.t === 'pointer' && !/^(move|down|up|leave|rel|touch_down|touch_move|touch_up)$/.test(raw.op as string)) return null;
  if (raw.t === 'clipboard_img' && (
    (raw.seq as number) < 1 || !(raw.mime as string) ||
    (raw.size as number) <= 0 || (raw.size as number) > MAX_CLIP_IMAGE_BYTES
  )) return null;
  return raw as unknown as ControlMessage;
}

export function parseControlMessage(json: string): ControlMessage | null {
  try { return validateControlMessage(JSON.parse(json)); } catch { return null; }
}

export const formatBytes = (bytes: number): string => {
  const b = Math.max(0, Math.round(bytes));
  return b < K ? b + ' B' : b < M ? Math.round(b / K) + ' KB' : (b / M).toFixed(b < 10 * M ? 1 : 0) + ' MB';
};

export const randomHex16 = (): string =>
  [...crypto.getRandomValues(new Uint8Array(8))].map((x) => (x + 256).toString(16).slice(1)).join('');

export const pickImageMime = (types: readonly string[]): string | null =>
  ['image/png', 'image/jpeg', 'image/webp'].find((p) => types.includes(p))
  ?? types.find((t) => /^image\//i.test(t)) ?? null;

export function validateDropFiles(files: readonly { name: string; size: number }[]): string | null {
  if (files.length > MAX_DROP_FILES) return `Too many files (max ${MAX_DROP_FILES})`;
  let total = 0;
  for (const f of files) {
    if (f.size > MAX_DROP_FILE_BYTES) return `${f.name} exceeds ${formatBytes(MAX_DROP_FILE_BYTES)}`;
    total += f.size;
  }
  return total > MAX_DROP_BATCH_BYTES ? `Batch exceeds ${formatBytes(MAX_DROP_BATCH_BYTES)}` : null;
}

const REP = '%EF%BF%BD', encCh = (s: string) => { try { return encodeURIComponent(s); } catch { return REP; } };
const stripCtl = (s: string) => (s || '').replace(/[\x00-\x1f\x7f]/g, '');
function encodeDropName(raw: string): string {
  const s = stripCtl(raw) || 'file', full = encCh(s);
  if (full.length <= 1024 && full !== REP) return full;
  const dot = s.lastIndexOf('.'), d = s.length - dot;
  const e = dot > 0 && d > 1 && d <= 16 ? encCh(s.slice(dot)) : '';
  const ext = e !== REP && e.length <= 256 ? e : '', lim = 1024 - ext.length;
  let out = '';
  for (const ch of ext ? s.slice(0, dot) : s) {
    const c = encCh(ch);
    if (out.length + c.length > lim) break;
    out += c;
  }
  return (out || 'file') + ext;
}

const cleanDropMime = (raw: string): string => {
  const s = stripCtl(raw).trim().slice(0, 256);
  return s.includes('/') ? s : '';
};

export function buildDropHeaders(
  tok: string, winId: number, x: number, y: number,
  name: string, mime: string, index: number, count: number, batchId = '',
): Record<string, string> {
  return {
    Authorization: 'Bearer ' + tok,
    'X-Cast-Win': '' + winId, 'X-Cast-X': '' + x, 'X-Cast-Y': '' + y,
    'X-Cast-Name': encodeDropName(name), 'X-Cast-Mime': cleanDropMime(mime),
    'X-Cast-Count': '' + count,
    ...(count > 1 ? { 'X-Cast-Batch': batchId, 'X-Cast-Index': '' + index } : {}),
  };
}
