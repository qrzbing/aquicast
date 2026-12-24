// Per-stream WebCodecs VideoDecoder pool (Annex-B H.264/HEVC & AV1).

import {
  BASELINE_PROFILE, FLAG_CONFIG_INLINE, FLAG_DISCONTINUITY, FRAME_CONFIG, FRAME_KEY,
  type LayoutStream, type VideoHeader,
} from '../core/proto.ts';
import { removeStreamTex, type FrameSource } from './renderer_webgl2.ts';

export interface DecoderPool {
  sync(streams: LayoutStream[]): void;
  feed(h: VideoHeader, pay: Uint8Array): void;
  checkStalls(): void;
  recoverAll(reason: string): void;
  closeAll(): void;
}

interface Dec { _s: LayoutStream; _dec: VideoDecoder | null; _cfg: Uint8Array | null; _wk: boolean; }

const getVD = () => globalThis.VideoDecoder;
const cfg = (codec: string): VideoDecoderConfig => ({ codec, optimizeForLatency: true });

export async function detectProfiles(): Promise<string[] | null> {
  const VD = getVD();
  if (!VD) return null;
  try { if (!(await VD.isConfigSupported(cfg('avc1.42001e'))).supported) return null; } catch { return null; }
  const out: string[] = [];
  for (const [c, ...ns] of [['av01.0.08M.08', 'per-window-av1'], ['hvc1.1.6.L123.B0', 'per-window-hevc', 'atlas-hevc']]) {
    try { if ((await VD.isConfigSupported(cfg(c))).supported) out.push(...ns); } catch {}
  }
  return [...out, BASELINE_PROFILE];
}

export class WebCodecsDecoderPool implements DecoderPool {
  declare sync: (streams: LayoutStream[]) => void;
  declare feed: (h: VideoHeader, pay: Uint8Array) => void;
  declare checkStalls: () => void;
  declare recoverAll: (reason: string) => void;
  declare closeAll: () => void;

  constructor(
    onF: (sid: number, f: FrameSource, ptsUs: number) => void,
    onK: (sid: number, r: string) => void,
    onQ: (sid: number, d: number) => boolean,
  ) {
    const decs = new Map<number, Dec>();
    const alive = (d: Dec) => decs.get(d._s.id) === d;
    const close = (d: Dec) => { try { d._dec?.close(); } catch {} };
    const init = (d: Dec) => {
      close(d); d._dec = null; d._wk = true;
      const VD = getVD();
      if (!VD) return;
      const v = new VD({
        output: (f) => (alive(d) && d._dec === v ? onF(d._s.id, f, f.timestamp) : f.close()),
        error: () => { if (alive(d) && d._dec === v) recover(d, 'err'); },
      });
      try { v.configure(cfg(d._s.codec)); d._dec = v; return; } catch {}
      v.close();
    };
    const recover = (d: Dec, r: string) => { if (alive(d)) init(d), onK(d._s.id, r); };
    const qChk = (d: Dec) => onQ(d._s.id, d._dec?.decodeQueueSize || 0) && (recover(d, 'stall'), true);
    const drop = (d: Dec, id: number) => { decs.delete(id); close(d); removeStreamTex(id); };

    Object.assign(this, {
      sync(streams: LayoutStream[]) {
        for (const s of streams) {
          let d = decs.get(s.id);
          const o = d?._s;
          if (!o || s.codec !== o.codec || s.w !== o.w || s.h !== o.h || s.fps !== o.fps) {
            if (!d) decs.set(s.id, d = { _s: s } as Dec);
            else d._s = s, d._cfg = null;
            init(d);
          }
        }
        decs.forEach((d, id) => streams.some((s) => s.id === id) || drop(d, id));
      },
      feed(h: VideoHeader, pay: Uint8Array) {
        const sid = h.streamId, d = decs.get(sid);
        if (!d) return;
        if (h.type === FRAME_CONFIG) { d._cfg = pay; return; }
        const key = h.type === FRAME_KEY;
        if (h.flags & FLAG_DISCONTINUITY) { init(d); if (!key) return onK(sid, 'disc'); }
        const dec = d._dec;
        if (dec?.state !== 'configured') return recover(d, 'init');
        if (qChk(d) || (!key && d._wk)) return;
        let data = pay;
        if (key) {
          const c = d._cfg;
          if (!(h.flags & FLAG_CONFIG_INLINE) && c?.length) data = new Uint8Array(c.length + pay.length), data.set(c), data.set(pay, c.length);
          d._wk = false;
        }
        try { dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: h.ptsUs, data })); }
        catch { recover(d, 'err'); }
      },
      checkStalls: () => decs.forEach(qChk),
      recoverAll: (r: string) => decs.forEach((d) => recover(d, r)),
      closeAll: () => decs.forEach(drop),
    });
  }
}
