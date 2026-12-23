// Aquicast v1 wire protocol codec, validators, UV-inset math, and origin/token helpers.
// Pure logic: zero DOM or browser APIs.

export const PROTOCOL_VERSION = 1, VIDEO_HEADER_SIZE = 24;
export const FRAME_CONFIG = 1, FRAME_KEY = 2, FRAME_DELTA = 3;
export const FLAG_DISCONTINUITY = 1, FLAG_CONFIG_INLINE = 2;
export const MAX_CTRL_BYTES = 65536, MAX_CLIPBOARD_BYTES = 262144;
export const WS_CLOSE_AUTH_FAILED = 4001, WS_CLOSE_PROTO_MISMATCH = 4002, WS_CLOSE_SUPERSEDED = 4003;
export const BASELINE_PROFILE = 'atlas-h264';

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
  parentWinId: number; focused: boolean; imeActive: boolean;
}
export interface PongStats { submitted: number; encoded: number; dropped: number; encLatUs: number; }
export interface ClientHelloMsg { t: 'client_hello'; v: number; auth: string; profiles: string[]; maxStreams: number; maxTexSize: number; maxFps: number; }
export interface ServerHelloMsg { t: 'server_hello'; v: number; profile: string; emitter: string; features: string[]; }
export interface ErrorMsg { t: 'error'; code: number; msg: string; }
export interface LayoutMsg { t: 'layout'; epoch: number; gutter: number; streams: LayoutStream[]; tiles: LayoutTile[]; }
export interface WinMetaMsg { t: 'win_meta'; winId: number; title?: string; imeActive?: boolean; }
export interface WinCtrlMsg { t: 'win_ctrl'; winId: number; op: 'resize' | 'focus' | 'close'; w?: number; h?: number; scale?: number; focused?: boolean; }
export interface KeyframeReqMsg { t: 'keyframe_req'; streamId: number; reason: string; }
export type PointerOp = 'move' | 'down' | 'up' | 'leave' | 'rel' | 'touch_down' | 'touch_move' | 'touch_up';
export interface PointerMsg { t: 'pointer'; winId: number; op: PointerOp; x?: number; y?: number; dx?: number; dy?: number; btn?: number; id?: number; src?: 'mouse' | 'touch' | 'ray'; ts: number; }
export interface WheelMsg { t: 'wheel'; winId: number; x: number; y: number; dx: number; dy: number; discrete: boolean; ts: number; }
export interface KeyMsg { t: 'key'; winId: number; code: number; down: boolean; mods: number; locked: number; ts: number; }
export interface ImeMsg { t: 'ime'; winId: number; commit: string; preedit: string; cursor: number; delBefore: number; delAfter: number; }
export interface ClipboardMsg { t: 'clipboard'; text: string; seq: number; }
export interface PingMsg { t: 'ping'; t0: number; }
export interface PongMsg { t: 'pong'; t0: number; serverUs?: number; stats?: PongStats; }
export type ControlMessage =
  | ClientHelloMsg | ServerHelloMsg | ErrorMsg | LayoutMsg | WinMetaMsg | WinCtrlMsg
  | KeyframeReqMsg | PointerMsg | WheelMsg | KeyMsg | ImeMsg | ClipboardMsg | PingMsg | PongMsg;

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
    return typeof m?.t === 'string' && (m.t !== 'layout' || (m.streams && m.tiles)) ? m : null;
  } catch { return null; }
}

// Strict validator covering all 14 control message types (tree-shaken out of web bundle).
function hasShape(o: unknown, spec: string): boolean {
  if (!isObj(o)) return false;
  for (const tok of spec.split(' ')) {
    const v = o[tok.slice(0, -2)], k = tok.at(-1);
    if (k === 'n' ? !isNum(v)
      : k === 's' ? typeof v !== 'string'
      : k === 'b' ? typeof v !== 'boolean'
      : !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) return false;
  }
  return true;
}

const STREAM_SPEC = 'id:n codec:s w:n h:n fps:n';
const TILE_SPEC = 'winId:n streamId:n x:n y:n w:n h:n lw:n lh:n scale:n title:s appId:s parentWinId:n focused:b imeActive:b';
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
  ping: 't0:n',
  pong: 't0:n',
};

export function validateControlMessage(raw: unknown): ControlMessage | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  const spec = ALL_SPECS[raw.t];
  if (!spec || !hasShape(raw, spec)) return null;
  if (raw.t === 'layout' && (
    !Array.isArray(raw.streams) || !Array.isArray(raw.tiles) ||
    !raw.streams.every((s) => hasShape(s, STREAM_SPEC)) ||
    !raw.tiles.every((t) => hasShape(t, TILE_SPEC))
  )) return null;
  if (raw.t === 'win_meta' && (
    (raw.title !== undefined && typeof raw.title !== 'string') ||
    (raw.imeActive !== undefined && typeof raw.imeActive !== 'boolean')
  )) return null;
  if (raw.t === 'win_ctrl' && !/^(resize|focus|close)$/.test(raw.op as string)) return null;
  if (raw.t === 'pointer' && !/^(move|down|up|leave|rel|touch_down|touch_move|touch_up)$/.test(raw.op as string)) return null;
  return raw as unknown as ControlMessage;
}

export function parseControlMessage(json: string): ControlMessage | null {
  try { return validateControlMessage(JSON.parse(json)); } catch { return null; }
}
