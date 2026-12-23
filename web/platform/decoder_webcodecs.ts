// Per-stream WebCodecs VideoDecoder pool (Annex-B H.264/HEVC & AV1).

import {
  BASELINE_PROFILE, FLAG_CONFIG_INLINE, FLAG_DISCONTINUITY, FRAME_CONFIG, FRAME_KEY,
  type LayoutStream, type VideoHeader,
} from '../core/proto.ts';
import { removeStreamTex } from './renderer_webgl2.ts';

interface Dec { _s: LayoutStream; _dec: VideoDecoder | null; _cfg: Uint8Array | null; _wk: boolean; }

const decs = new Map<number, Dec>(), VD = globalThis.VideoDecoder;
const cfg = (codec: string, hw?: number | boolean): VideoDecoderConfig =>
  ({ codec, optimizeForLatency: true, ...(hw ? { hardwareAcceleration: 'prefer-hardware' as const } : {}) });

let _onF: (sid: number, f: VideoFrame) => void;
let _onK: (sid: number, r: string) => void;
let _onQ: (sid: number, d: number) => boolean;

export async function detectProfiles(): Promise<string[]> {
  const out: string[] = [];
  if (VD) {
    for (const [c, ...ns] of [['av01.0.08M.08', 'per-window-av1'], ['hvc1.1.6.L123.B0', 'per-window-hevc', 'atlas-hevc']]) {
      try { if ((await VD.isConfigSupported(cfg(c, 1))).supported) out.push(...ns); } catch {}
    }
  }
  return [...out, BASELINE_PROFILE];
}

export function initDecoders(
  onF: (sid: number, f: VideoFrame) => void,
  onK: (sid: number, r: string) => void,
  onQ: (sid: number, d: number) => boolean,
): void { _onF = onF; _onK = onK; _onQ = onQ; }

const alive = (d: Dec) => decs.get(d._s.id) === d;
const closeDec = (d: Dec) => { try { d._dec?.close(); } catch {} };

function initDec(d: Dec): void {
  closeDec(d);
  d._dec = null; d._wk = true;
  if (!VD) return;
  const v = new VD({ output: (f) => (alive(d) ? _onF(d._s.id, f) : f.close()), error: () => recover(d, 'err') });
  for (const hw of [1, 0]) {
    try { v.configure(cfg(d._s.codec, hw)); d._dec = v; return; } catch {}
  }
  v.close();
}

const recover = (d: Dec, reason: string) => { if (alive(d)) initDec(d), _onK(d._s.id, reason); };
const qChk = (d: Dec) => _onQ(d._s.id, d._dec?.decodeQueueSize || 0) && (recover(d, 'stall'), true);
const drop = (d: Dec, id: number) => { decs.delete(id); closeDec(d); removeStreamTex(id); };

export function syncDecoders(streams: LayoutStream[]): void {
  for (const s of streams) {
    let d = decs.get(s.id);
    const o = d?._s;
    if (!o || s.codec !== o.codec || s.w !== o.w || s.h !== o.h) {
      if (!d) decs.set(s.id, d = { _s: s } as Dec);
      else d._s = s, d._cfg = null;
      initDec(d);
    }
  }
  decs.forEach((d, id) => streams.some((s) => s.id === id) || drop(d, id));
}

export function feedStream(h: VideoHeader, pay: Uint8Array): void {
  const sid = h.streamId, d = decs.get(sid);
  if (!d) return;
  if (h.type === FRAME_CONFIG) { d._cfg = pay; return; }
  const key = h.type === FRAME_KEY;
  if (h.flags & FLAG_DISCONTINUITY) { initDec(d); if (!key) return _onK(sid, 'disc'); }
  const dec = d._dec;
  if (dec?.state !== 'configured') return recover(d, 'init');
  if (qChk(d)) return;
  if (!key && d._wk) return;
  let data = pay;
  if (key) {
    const c = d._cfg;
    if (!(h.flags & FLAG_CONFIG_INLINE) && c?.length) {
      data = new Uint8Array(c.length + pay.length);
      data.set(c); data.set(pay, c.length);
    }
    d._wk = false;
  }
  try { dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: h.ptsUs, data })); }
  catch { recover(d, 'err'); }
}

export const checkDecoderStalls = (): void => decs.forEach(qChk);
export const recoverAllDecoders = (reason: string): void => decs.forEach((d) => recover(d, reason));
export const closeAllDecoders = (): void => decs.forEach(drop);
