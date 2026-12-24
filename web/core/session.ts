// Aquicast v1 session state machine: auth handshake, ping/pong heartbeat,
// keyframe_req throttling, decoder stall tracking, and stats aggregation.
// Pure logic: zero DOM or browser APIs.

import {
  isValidWorkspace, MAX_WORKSPACE, PROTOCOL_VERSION, WS_CLOSE_AUTH_FAILED, WS_CLOSE_MAX_CLIENTS,
  type ClientHelloMsg, type ClientMode, type ControlMessage, type KeyframeReqMsg, type PingMsg, type PongMsg,
} from './proto.ts';

export const AUTH_TIMEOUT_MS = 3000, PING_INTERVAL_MS = 2000, PONG_TIMEOUT_MS = 8000;
export const KEYFRAME_THROTTLE_MS = 250, STALL_QUEUE_LIMIT = 3, STALL_DURATION_MS = 150;

export type SessionState = 'disconnected' | 'connecting' | 'authenticating' | 'connected' | 'error';
export interface ClientViewport { vw?: number; vh?: number; dpr?: number; }
export interface ClientCaps extends ClientViewport {
  profiles: string[]; maxStreams: number; maxTexSize: number; maxFps: number;
  clientId?: string; mode?: ClientMode; pinWinId?: number; ws?: number;
}
export interface SessionStats {
  fps: number; rttMs: number; encLatUs: number; kbps: number;
  framesDecoded: number; dropped: number; profile: string; emitter: string;
}
export interface Session {
  _state: SessionState; _profile: string; _emitter: string; _features: string[]; _ws: number;
  _err: string; _closeCode: number;
  _pingAt: number; _pongAt: number; _rtt: number; _lat: number; _dropped: number;
  _wAt: number; _wF: number; _wB: number; _fps: number; _kbps: number; _frames: number;
  _kf: Map<number, number>; _stall: Map<number, number>;
}

const isFatal = (c: number) => c >= WS_CLOSE_AUTH_FAILED && c <= WS_CLOSE_MAX_CLIENTS;
const fail = (s: Session, err: string) => (s._state = 'error', s._err = err), mp = () => new Map<number, number>();

export const createSession = (): Session => ({
  _state: 'disconnected', _profile: '', _emitter: '', _features: [], _ws: 0, _err: '', _closeCode: 0,
  _pingAt: 0, _pongAt: 0, _rtt: 0, _lat: 0, _dropped: 0,
  _wAt: 0, _wF: 0, _wB: 0, _fps: 0, _kbps: 0, _frames: 0, _kf: mp(), _stall: mp(),
});

export const sessionRoll = (s: Session, now: number): void => {
  const dt = now - (s._wAt ||= now);
  if (dt >= 1e3) s._fps = (s._wF * 1e3 / dt) | 0, s._kbps = (s._wB * 8 / dt) | 0, s._wF = s._wB = 0, s._wAt = now;
};

export const sessionBeginConnect = (s: Session): void => {
  s._state = 'connecting'; s._err = ''; s._closeCode = 0; s._features = []; s._ws = 0;
};

export const sessionHasFeature = (s: Session, name: string): boolean => s._features.includes(name);

export const sessionSyncCodec = (s: Session, codec: string): void => {
  if (/^avc1/i.test(codec)) s._profile = 'atlas-h264';
  else if (/^(hvc1|hev1)/i.test(codec)) s._profile = 'atlas-hevc';
};

export const sessionOnOpen = (
  s: Session, auth: string, caps: ClientCaps, now: number, vp?: ClientViewport,
): ClientHelloMsg => {
  s._state = 'authenticating'; s._pingAt = s._pongAt = s._wAt = now; s._wF = s._wB = 0;
  const m: ClientHelloMsg = {
    t: 'client_hello', v: PROTOCOL_VERSION, auth,
    profiles: caps.profiles, maxStreams: caps.maxStreams, maxTexSize: caps.maxTexSize, maxFps: caps.maxFps,
  };
  const vw = vp?.vw ?? caps.vw, vh = vp?.vh ?? caps.vh, dpr = vp?.dpr ?? caps.dpr;
  if (vw != null) m.vw = vw;
  if (vh != null) m.vh = vh;
  if (dpr != null) m.dpr = dpr;
  if (caps.clientId) m.clientId = caps.clientId;
  if (caps.mode) m.mode = caps.mode;
  if (caps.pinWinId != null && Number.isFinite(caps.pinWinId) && caps.pinWinId > 0) m.pinWinId = caps.pinWinId;
  if (caps.ws != null && Number.isInteger(caps.ws) && caps.ws >= 0 && caps.ws <= MAX_WORKSPACE) m.ws = caps.ws;
  return m;
};

export function sessionOnControl(s: Session, m: ControlMessage, now: number): { reply?: PongMsg; fatal?: boolean } {
  const t = m.t;
  if (t === 'server_hello') {
    if (m.v !== 1) return fail(s, 'v' + m.v), { fatal: true };
    s._state = 'connected'; s._profile = m.profile; s._emitter = m.emitter; s._features = m.features;
    s._ws = isValidWorkspace(m.ws) ? m.ws : 0;
    s._pingAt = s._pongAt = now;
  } else if (t === 'error') {
    s._err = `${m.code} ${m.msg}`;
    if (isFatal(m.code)) return s._state = 'error', s._closeCode = m.code, { fatal: true };
  } else if (t === 'ping') return { reply: { t: 'pong', t0: m.t0 } };
  else if (t === 'pong') {
    s._pongAt = now; s._rtt = Math.max(0, (now - m.t0) | 0);
    const st = m.stats;
    if (st) s._dropped = st.dropped, st.encLatUs && (s._lat = st.encLatUs);
  }
  return {};
}

export const sessionOnClose = (s: Session, code: number, reason = ''): void => {
  const f = isFatal(code);
  s._closeCode = code; s._stall.clear(); s._kf.clear(); s._features = []; s._ws = 0;
  s._state = f ? 'error' : 'disconnected';
  if (reason || f) s._err = reason || '' + code;
};

export function sessionTick(s: Session, now: number): { sendPing?: PingMsg; timedOut?: 'auth' | 'pong' } {
  const dt = now - s._pongAt;
  return s._state === 'authenticating' && dt >= 3e3 ? (fail(s, 'auth'), { timedOut: 'auth' })
    : s._state !== 'connected' ? {}
    : dt >= 8e3 ? (s._state = 'disconnected', s._err = 'timeout', { timedOut: 'pong' })
    : now - s._pingAt >= 2e3 ? (s._pingAt = now, { sendPing: { t: 'ping', t0: now } })
    : {};
}

export const sessionRequestKeyframe = (s: Session, sid: number, reason: string, now: number): KeyframeReqMsg | null => {
  const p = s._kf.get(sid);
  return p != null && now - p < 250 ? null : (s._kf.set(sid, now), { t: 'keyframe_req', streamId: sid, reason });
};

export const sessionReportQueue = (s: Session, sid: number, q: number, now: number): boolean => {
  if (q <= 3) return s._stall.delete(sid), false;
  const t = s._stall.get(sid);
  return t == null ? (s._stall.set(sid, now), false) : now - t > 150 ? (s._stall.delete(sid), true) : false;
};

export const sessionRecordFrame = (s: Session, latUs: number, bytes: number, now: number): void => {
  s._frames++; s._wF++; s._wB += bytes; if (latUs) s._lat = latUs; sessionRoll(s, now);
};

export const sessionGetStats = (s: Session, now: number): SessionStats => (
  sessionRoll(s, now),
  { fps: s._fps, rttMs: s._rtt, encLatUs: s._lat, kbps: s._kbps, framesDecoded: s._frames, dropped: s._dropped, profile: s._profile, emitter: s._emitter }
);
