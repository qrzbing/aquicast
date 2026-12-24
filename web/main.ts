// Aquicast v1 Web Client entry point.

import {
  applyWinMeta, arrangeWindows, commitLayout, createLayoutState, focusWindow,
  moveWindow, recordFramePts, resetLayout, resizeWindow, resolveLayoutForFrame,
  type WindowFrame,
} from './core/layout.ts';
import {
  BASELINE_PROFILE, decodeVideoPacket, parseServerMessage, parseTokenFragment, WS_CLOSE_AUTH_FAILED,
  type ControlMessage, type LayoutTile,
} from './core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionOnClose, sessionOnControl, sessionOnOpen,
  sessionRecordFrame, sessionReportQueue, sessionRequestKeyframe, sessionRoll, sessionTick,
} from './core/session.ts';
import { MseDecoderPool } from './platform/decoder_mse.ts';
import { detectProfiles, WebCodecsDecoderPool, type DecoderPool } from './platform/decoder_webcodecs.ts';
import {
  btn, cap, copyClipboard, D, initInput, mk, nav, noop, on, onRemoteClipboard, pasteClipboard,
  pd, releaseAllKeys, setKeyboardLock, tog, tx, W,
} from './platform/dom_input.ts';
import { removeStreamTex, renderTile, uploadFrame, type FrameSource } from './platform/renderer_webgl2.ts';

const L = location, now = Date.now, fs = () => D.fullscreenElement;
const [bar, st, ss, wsEl, mb, imeEl, au, fm, at, ae] = D.querySelectorAll('[id]') as any;

const sess = createSession(), lay = createLayoutState();
const wins = new Map<number, HTMLDivElement>();

const forceMse = /(?:^|[?#&])mse=1(?:$|[&#])/.test(L.search + L.hash);
let ws: WebSocket | null = null, tok = parseTokenFragment(L.hash) || '', profs: string[] = [], mode = '';
let dec: DecoderPool | null = null;
if (tok) history.replaceState(null, '', L.pathname + L.search);

const vp = () => ({ w: wsEl.clientWidth, h: wsEl.clientHeight });
const send = (m?: ControlMessage | null) => { if (m && ws?.readyState === 1) ws.send(JSON.stringify(m)); };
const wc = (winId: number, op: 'focus' | 'close', x?: object) => send({ t: 'win_ctrl', winId, op, ...x } as ControlMessage);
const draw = (t: LayoutTile, r = wins.get(t.winId)) => r && renderTile(t.streamId, t, r.children[1] as HTMLCanvasElement);
const isOk = () => sess._state === 'connected';

const hud = () => {
  const s = sess._state, ok = isOk();
  sessionRoll(sess, now());
  st.style.color = ok ? '#2c5' : s === 'error' ? '#f55' : '#fa0';
  tx(st, ok ? sess._emitter || 'OK' : sess._err || s);
  tx(ss, ok ? `${mode} ${sess._fps}fps ${sess._lat / 1e3 | 0}ms ${sess._rtt}ms ${sess._profile}` : mode);
};

const showAuth = (err?: unknown) => { tx(ae, typeof err === 'string' ? err : ''); au.hidden = false; at.focus(); };
const box = (el: HTMLElement, f: WindowFrame) => { el.style.cssText = `left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px;z-index:${f.z}`; };
const syncBoxes = () => lay._wins.forEach((f) => {
  const r = wins.get(f.winId);
  if (r) box(r, f), tx(r.firstChild!.firstChild!, f.title || f.appId || '' + f.winId), tog(r, 'f', f.focused);
});
const arr = (tile: boolean) => (arrangeWindows(lay, vp(), tile), syncBoxes());
const focWin = (winId: number) => focusWindow(lay, winId) && (syncBoxes(), wc(winId, 'focus', { focused: true }));

initInput(send, lay, focWin, au, wsEl, imeEl, mb);
if (nav.maxTouchPoints) mb.hidden = false;

const onFrame = (sid: number, f: FrameSource, ptsUs: number) => {
  uploadFrame(sid, f);
  resolveLayoutForFrame(lay, sid, ptsUs)?.tiles.forEach((t) => t.streamId === sid && draw(t));
};
const onKey = (sid: number, r: string) => send(sessionRequestKeyframe(sess, sid, r, now()));
const onQ = (id: number, q: number) => sessionReportQueue(sess, id, q, now());

on(wsEl, 'pointerdown', (e: PointerEvent) => {
  const el = e.target as HTMLElement, win = el.closest<HTMLDivElement>('.w'), tag = el.tagName;
  if (!win || e.button || tag === 'CANVAS') return;
  const id: number = (win as any)._id;
  if (tag === 'A') return wc(id, 'close');
  const rz = tag === 'I';
  pd(e);
  if (!rz) focWin(id);
  const f = lay._wins.get(id)!, ox = e.clientX - (rz ? f.w : f.x), oy = e.clientY - (rz ? f.h : f.y);
  cap(el, e.pointerId);
  el.onpointermove = (m) => {
    const x = m.clientX - ox, y = m.clientY - oy;
    box(win, (rz ? resizeWindow(lay, id, x, y, devicePixelRatio, send) : moveWindow(lay, id, x, y, vp()))!);
  };
  el.onpointerup = el.onpointercancel = () => (el.onpointermove = null);
});

const connect = () => {
  if (!tok) return showAuth();
  if (ws) ws.onclose = null, ws.close();
  au.hidden = true; sessionBeginConnect(sess); hud();

  const sock = ws = new WebSocket('ws' + L.origin.slice(4) + '/ws');
  sock.binaryType = 'arraybuffer';

  sock.onopen = () => send(sessionOnOpen(sess, tok, { profiles: profs, maxStreams: 4, maxTexSize: 4096, maxFps: 60 }, now()));
  sock.onmessage = (ev) => {
    const t0 = now();
    if (typeof ev.data === 'string') {
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      send(sessionOnControl(sess, msg, t0).reply);
      if (msg.t === 'layout') {
        commitLayout(lay, msg, vp());
        dec!.sync(msg.streams);
        wins.forEach((r, id) => lay._wins.has(id) || (r.remove(), wins.delete(id)));
        msg.tiles.forEach((t) => {
          const id = t.winId;
          let r = wins.get(id);
          if (!r) {
            r = mk('div'); r.className = 'w'; (r as any)._id = id;
            r.innerHTML = '<header><span></span><a>×</a></header><canvas></canvas><i></i>';
            wsEl.append(r); wins.set(id, r);
          }
          draw(t, r);
        });
        syncBoxes();
      } else if (msg.t === 'win_meta') applyWinMeta(lay, msg) && syncBoxes();
      else if (msg.t === 'clipboard') onRemoteClipboard(msg);
    } else {
      const p = decodeVideoPacket(ev.data);
      if (!p) return;
      const h = p.header;
      if (h.layoutEpoch) recordFramePts(lay, h.streamId, h.ptsUs, h.layoutEpoch);
      dec!.feed(h, p.payload);
      sessionRecordFrame(sess, h.encLatUs, p.payload.length, t0);
    }
  };
  sock.onclose = (ev) => {
    const c = ev.code;
    ws = null; releaseAllKeys(); dec?.closeAll();
    tx(wsEl, ''); wins.clear();
    resetLayout(lay); sessionOnClose(sess, c, ev.reason); hud();
    if (c === WS_CLOSE_AUTH_FAILED) showAuth('Auth');
    else if (c < WS_CLOSE_AUTH_FAILED) setTimeout(() => !ws && connect(), 2000);
  };
};

const addB = (lb: string, fn: () => void) => btn(bar, lb, fn);
addB('Tile', () => arr(true));
addB('Casc', () => arr(false));
const bFull = addB('Full', () => (fs() ? D.exitFullscreen() : D.body.requestFullscreen()).catch(noop));
addB('Paste', pasteClipboard);
addB('Copy', copyClipboard);
const bIme = addB('IME', () => (tog(bIme, 'on', !(mb.hidden = !mb.hidden)), imeEl.focus()));
addB('Key', showAuth);

on(D, 'fullscreenchange', () => setKeyboardLock(tog(bFull, 'on', !!fs())));
on(D, 'visibilitychange', () => { D.hidden ? releaseAllKeys() : isOk() && dec?.recoverAll('vis'); });
on(W, 'resize', () => { if (lay._wins.size === 1 || vp().w < 720) arr(true); });
on(W, 'hashchange', () => {
  const t = parseTokenFragment(L.hash);
  if (t) tok = t, history.replaceState(null, '', L.pathname + L.search), connect();
});
on(fm, 'submit', (e: Event) => { pd(e); tok = at.value.trim(); at.value = ''; connect(); });

setInterval(() => {
  const t = sessionTick(sess, now());
  send(t.sendPing);
  if (t.timedOut) ws?.close();
  if (isOk()) dec?.checkStalls();
  hud();
}, 250);

(async () => {
  const wcProfs = !forceMse && W.isSecureContext ? await detectProfiles() : null;
  if (wcProfs) mode = 'WC', profs = wcProfs, dec = new WebCodecsDecoderPool(onFrame, onKey, onQ);
  else mode = 'MSE', profs = [BASELINE_PROFILE], dec = new MseDecoderPool(onFrame, onKey, onQ, removeStreamTex);
  hud(); connect();
})();
