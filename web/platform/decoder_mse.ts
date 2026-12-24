// Pure-TS Annex-B H.264 -> fMP4 box muxer and plain-HTTP MSE/ManagedMediaSource decoder pool.
// Pure muxer exports have zero DOM dependencies so Node tests can import this module directly.

import { FLAG_DISCONTINUITY, FRAME_CONFIG, FRAME_KEY, type LayoutStream, type VideoHeader } from '../core/proto.ts';

type Part = Uint8Array | number[];
const TICK = 1500; // 16.67 ms at 90 kHz
const zs = (n: number) => new Uint8Array(n);
const MAT = zs(36);
MAT[1] = MAT[17] = 1; MAT[32] = 64;

const u16 = (v: number) => [v >>> 8, v], u32 = (v: number) => [v >>> 24, v >>> 16, v >>> 8, v];
const cc = (s: string) => [...s].map((c) => c.charCodeAt(0));
const eq = (a: Uint8Array | null | undefined, b: Uint8Array) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
const noop = () => {}, ae = (t: EventTarget, e: string, f: () => void) => t.addEventListener(e, f);
const U1 = u32(1), TS = u32(90000);

const cat = (ps: Part[]): Uint8Array => {
  let n = 0, o = 0;
  for (const p of ps) n += p.length;
  const r = zs(n);
  for (const p of ps) r.set(p, o), o += p.length;
  return r;
};

const box = (t: string, ...p: Part[]): Uint8Array => {
  const r = cat([zs(8), ...p]);
  r.set(u32(r.length));
  for (let i = 0; i < 4; i++) r[4 + i] = t.charCodeAt(i);
  return r;
};
const fbox = (t: string, v: number, f: number, ...p: Part[]) => box(t, [v, f >>> 16, f >>> 8, f], ...p);
const f0 = (t: string, ...p: Part[]) => fbox(t, 0, 0, ...p);

export function splitAnnexBNals(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [], n = data.length;
  let s = -1;
  for (let i = 0; i < n - 2; i++) {
    if (data[i] || data[i + 1]) continue;
    const sc = data[i + 2] === 1 ? 3 : i + 3 < n && !data[i + 2] && data[i + 3] === 1 ? 4 : 0;
    if (sc) { if (s >= 0 && i > s) out.push(data.subarray(s, i)); s = i + sc; i = s - 1; }
  }
  if (s >= 0 && s < n) out.push(data.subarray(s, n));
  return out;
}

export function extractSpsPps(nals: Uint8Array[]): { sps: Uint8Array | null; pps: Uint8Array | null } {
  let sps: Uint8Array | null = null, pps: Uint8Array | null = null;
  for (const n of nals) if (n.length) { const t = n[0] & 31; if (t === 7) sps = n; else if (t === 8) pps = n; }
  return { sps, pps };
}

export function buildFmp4InitSegment(sps: Uint8Array, pps: Uint8Array, width: number, height: number): Uint8Array {
  const avcC = box('avcC', [1, sps[1] ?? 66, sps[2] ?? 0, sps[3] ?? 30, 255, 225, ...u16(sps.length)], sps, [1, ...u16(pps.length)], pps);
  const avc1 = box('avc1', zs(6), u16(1), zs(16), u16(width), u16(height), u32(0x480000), u32(0x480000), zs(4), u16(1), zs(32), u16(24), [255, 255], avcC);
  const stbl = box('stbl', f0('stsd', U1, avc1), ...['stts', 'stsc', 'stsz', 'stco'].map((t, i) => f0(t, zs(i === 2 ? 8 : 4))));
  const minf = box('minf', fbox('vmhd', 0, 1, zs(8)), box('dinf', f0('dref', U1, fbox('url ', 0, 1))), stbl);
  const mdia = box('mdia', f0('mdhd', zs(8), TS, zs(4), u16(0x55c4), zs(2)), f0('hdlr', zs(4), cc('vide'), zs(13)), minf);
  const trak = box('trak', fbox('tkhd', 0, 3, zs(8), U1, zs(24), MAT, u16(width), zs(2), u16(height), zs(2)), mdia);
  const mvhd = f0('mvhd', zs(8), TS, zs(4), u32(0x10000), u16(0x100), zs(10), MAT, zs(24), u32(2));
  return cat([box('ftyp', cc('isom\0\0\x02\0isomiso5avc1')), box('moov', mvhd, trak, box('mvex', f0('trex', U1, U1, zs(12))))]);
}

export function buildFmp4MediaSegment(
  seqNum: number, decodeTimeTicks: number, durationTicks: number, nals: Uint8Array[], isKey: boolean,
): Uint8Array {
  const sl = nals.filter((n) => n.length && ((n[0] & 31) < 7 || (n[0] & 31) > 9));
  if (!sl.length) return zs(0);
  let sz = 0, off = 0;
  for (const n of sl) sz += 4 + n.length;
  const pay = zs(sz);
  for (const n of sl) pay.set(u32(n.length), off), pay.set(n, off + 4), off += 4 + n.length;
  const tfdt = fbox('tfdt', 1, 0, u32((decodeTimeTicks / 4294967296) | 0), u32(decodeTimeTicks >>> 0));
  const trun = fbox('trun', 0, 0x701, U1, u32(108), u32(durationTicks), u32(sz), u32(isKey ? 0x02000000 : 0x01010000));
  return cat([box('moof', f0('mfhd', u32(seqNum)), box('traf', fbox('tfhd', 0, 0x20000, U1), tfdt, trun)), box('mdat', pay)]);
}

interface Seg { _b: Uint8Array; _i?: number; }
interface MseDec {
  _s: LayoutStream; _v?: HTMLVideoElement | null; _ms?: MediaSource | null; _sb?: SourceBuffer | null; _url?: string;
  _sps?: Uint8Array | null; _pps?: Uint8Array | null; _in?: boolean; _wk?: boolean; _pl?: boolean;
  _tr?: boolean; _ta: number; _ix: number; _pts: number; _rf: number; _q: Seg[]; _tm: [number, number][];
}

export class MseDecoderPool {
  declare sync: (streams: LayoutStream[]) => void;
  declare feed: (h: VideoHeader, pay: Uint8Array) => void;
  declare checkStalls: () => void;
  declare recoverAll: (reason: string) => void;
  declare closeAll: () => void;

  constructor(
    onF: (sid: number, v: HTMLVideoElement, ptsUs: number) => void,
    onK: (sid: number, r: string) => void,
    onQ: (sid: number, d: number) => boolean,
    onDrop?: (sid: number) => void,
  ) {
    const g = globalThis as any, MMS = g.ManagedMediaSource, MS: typeof MediaSource | undefined = MMS || g.MediaSource || g.WebKitMediaSource;
    const decs = new Map<number, MseDec>(), mc = (c: string) => `video/mp4; codecs="${c}"`;
    const alive = (d: MseDec) => decs.get(d._s.id) === d;
    const emit = (d: MseDec, mt: number) => {
      const v = d._v;
      if (v && alive(d) && v.readyState >= 2 && v.videoWidth) onF(d._s.id, v, d._tm.findLast((x) => x[0] === Math.round(mt * 60))?.[1] ?? d._pts);
    };
    const sched = (d: MseDec) => { if (!d._rf && alive(d)) d._rf = requestAnimationFrame(() => (d._rf = 0, d._v && emit(d, d._v.currentTime))); };
    const close = (d: MseDec) => {
      if (d._rf) cancelAnimationFrame(d._rf), d._rf = 0;
      d._q.length = d._tm.length = d._ix = d._ta = 0;
      d._sb = d._ms = null; d._pl = d._tr = d._in = false;
      const v = d._v;
      if (v) { d._v = null; try { v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load(); v.remove(); } catch {} }
      if (d._url) { try { URL.revokeObjectURL(d._url); } catch {} d._url = ''; }
    };
    const recover = (d: MseDec, r: string) => { if (alive(d)) init(d), onK(d._s.id, r); };
    const drop = (d: MseDec, id: number) => (decs.delete(id), close(d), onDrop?.(id));
    const pushInit = (d: MseDec) => {
      if (d._sps && d._pps && !d._in) d._q.push({ _b: buildFmp4InitSegment(d._sps, d._pps, d._s.w, d._s.h), _i: 1 }), d._in = true;
    };
    const rm = (d: MseDec, sb: SourceBuffer, t: number) => (d._tr = true, sb.remove(0, t));

    const pump = (d: MseDec) => {
      const ms = d._ms, v = d._v;
      if (!alive(d) || !ms || !v || ms.readyState !== 'open') return;
      if (!d._sb) {
        if (!d._sps || !d._pps || !MS) return;
        const m1 = mc('avc1.' + [1, 2, 3].map((i) => (d._sps![i] ?? 0).toString(16).padStart(2, '0')).join(''));
        try {
          const sb = d._sb = ms.addSourceBuffer(MS.isTypeSupported(m1) ? m1 : mc(d._s.codec));
          try { sb.mode = 'segments'; } catch {}
          ae(sb, 'error', () => { if (alive(d) && d._sb === sb) recover(d, 'err'); });
          ae(sb, 'updateend', () => {
            if (!alive(d) || d._sb !== sb) return;
            if (d._tr) { d._tr = false; try { if (!d._sb.buffered.length) d._wk = true, onK(d._s.id, 'trim'); } catch {} }
            sched(d); pump(d);
          });
        } catch { return onK(d._s.id, 'err'); }
      }
      const sb = d._sb;
      if (sb.updating) return;
      let b: TimeRanges | null = null;
      try {
        b = sb.buffered;
        if (b.length) {
          const L = b.length - 1, s = b.start(0), ls = b.start(L), e = b.end(L);
          if (!d._pl || e - v.currentTime > 0.12 || v.currentTime < ls) v.currentTime = d._pl ? Math.max(ls, e - 0.02) : ls;
          if (!d._pl || v.paused) d._pl = true, v.play().catch(noop);
          if (e - s > 3 && e > d._ta + 0.5) return d._ta = e, rm(d, sb, e - 1);
        }
      } catch {}
      const seg = d._q.shift();
      if (!seg) return;
      try { sb.appendBuffer(seg._b as BufferSource); }
      catch (err: any) {
        if (err?.name === 'QuotaExceededError' && b?.length) {
          d._q.unshift(seg);
          try { return rm(d, sb, Math.max(b.start(0), b.end(b.length - 1) - 0.5)); } catch {}
        }
        recover(d, 'err');
      }
    };

    const init = (d: MseDec) => {
      close(d); d._wk = true;
      if (!MS) return;
      const v = document.createElement('video');
      v.muted = v.defaultMuted = v.playsInline = v.autoplay = v.disableRemotePlayback = true;
      v.setAttribute('webkit-playsinline', '');
      // 1x1 in-viewport opacity:0 so Chromium/Safari keep HW decoding active.
      v.style.cssText = 'position:fixed;inset:0;width:1px;height:1px;opacity:0;pointer-events:none';
      document.body.append(v);
      const ms = d._ms = new MS(); d._v = v;
      v.onloadeddata = v.oncanplay = () => { if (alive(d) && d._v === v) sched(d); };
      v.onerror = () => { if (alive(d) && d._v === v) recover(d, 'err'); };
      const arm = () => {
        const rv = (v as any).requestVideoFrameCallback;
        if (rv) rv.call(v, (_: number, m: { mediaTime: number }) => alive(d) && d._v === v && (emit(d, m.mediaTime), arm()));
      };
      arm();
      ae(ms, 'sourceopen', () => alive(d) && d._ms === ms && pump(d));
      if (typeof MMS === 'function' && ms instanceof MMS) v.srcObject = ms as any;
      else v.src = d._url = URL.createObjectURL(ms);
    };

    Object.assign(this, {
      sync(streams: LayoutStream[]) {
        for (const s of streams) {
          let d = decs.get(s.id);
          const o = d?._s;
          if (!o || s.codec !== o.codec || s.w !== o.w || s.h !== o.h || s.fps !== o.fps) {
            d ? (d._s = s, d._sps = d._pps = null) : decs.set(s.id, d = { _s: s, _pts: 0, _rf: 0, _q: [], _tm: [] } as unknown as MseDec);
            init(d);
          }
        }
        decs.forEach((d, id) => streams.some((s) => s.id === id) || drop(d, id));
      },
      feed(h: VideoHeader, pay: Uint8Array) {
        const sid = h.streamId, d = decs.get(sid);
        if (!d?._ms) return;
        const nals = splitAnnexBNals(pay), { sps, pps } = extractSpsPps(nals);
        if (sps && !eq(d._sps, sps)) d._sps = sps.slice(), d._in = false;
        if (pps && !eq(d._pps, pps)) d._pps = pps.slice(), d._in = false;
        if (h.type === FRAME_CONFIG) return pushInit(d), pump(d);
        const key = h.type === FRAME_KEY, disc = !!(h.flags & FLAG_DISCONTINUITY);
        if (disc || d._q.length > 8) {
          let n = 0;
          d._q = d._q.filter((x) => x._i || (n++, false));
          d._ix -= n;
          if (!key) return d._wk = true, onK(sid, disc ? 'disc' : 'stall');
        }
        if (!key && d._wk) return;
        if (!d._sps || !d._pps) return onK(sid, 'init');
        pushInit(d);
        const idx = d._ix, seg = buildFmp4MediaSegment(idx + 1, idx * TICK, TICK, nals, key);
        if (!seg.length) return;
        d._ix++; d._pts = h.ptsUs;
        if (d._tm.push([idx, h.ptsUs]) > 16) d._tm.shift();
        if (key) d._wk = false;
        d._q.push({ _b: seg });
        pump(d);
      },
      checkStalls: () => decs.forEach((d) => onQ(d._s.id, d._q.length) && recover(d, 'stall')),
      recoverAll: (r: string) => decs.forEach((d) => recover(d, r)),
      closeAll: () => decs.forEach(drop),
    });
  }
}
