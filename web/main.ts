// Aquicast v1.1 Web Client entry point: Niri horizontal scrolling columns,
// dynamic viewport sizing, Mode 3 offscreen culling, allowlisted app launcher, and 0-window empty state.

import {
  applyWinMeta, clampScroll, commitLayout, createLayoutState, focusWindow,
  getEffectiveCols, getFocusedWinId, getOrderedWindows, getVisibleWinIds,
  recordFramePts, resetLayout, resolveLayoutForFrame, scrollColumns,
  scrollToWindow, setColumnMode,
} from './core/layout.ts';
import {
  BASELINE_PROFILE, decodeVideoPacket, formatBytes, parseServerMessage, parseTokenFragment, WS_CLOSE_AUTH_FAILED,
  type AppListMsg, type ControlMessage, type LayoutTile,
} from './core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionHasFeature, sessionOnClose, sessionOnControl,
  sessionOnOpen, sessionRecordFrame, sessionReportQueue, sessionRequestKeyframe, sessionRoll, sessionTick,
} from './core/session.ts';
import { MseDecoderPool } from './platform/decoder_mse.ts';
import { detectProfiles, WebCodecsDecoderPool, type DecoderPool } from './platform/decoder_webcodecs.ts';
import {
  blurIme, btn, clearDropState, clearPointerLockState, clearRemoteClipboardImg, closeModal, copyClipboard, D,
  exitPointerLock, focusIme, getLockedWinId, initInput, initTransfer, isModalOpen, isPointerLockDenied,
  isTouchInput, mk, nav, noop, on, onRemoteClipboard, onRemoteClipboardImg, pasteClipboard, pauseInput, pd,
  releaseAllKeys, requestWinPointerLock, setKeyboardLock, syncPointerLock, tog, tx, W,
} from './platform/dom_input.ts';
import { removeStreamTex, renderTile, uploadFrame, type FrameSource } from './platform/renderer_webgl2.ts';

const L = location, now = Date.now, fs = () => D.fullscreenElement;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => D.getElementById(id) as T;
const [st, ss, tabsEl, actEl, wsEl, trEl, plEl, ntEl, emEl, mb, imeEl, drEl, mdEl, au, fm, at, ae] =
  's t tabs act w tr pl nt em m i dr md a f k e'.split(' ').map($) as any;

const sess = createSession(), lay = createLayoutState();
const colsMap = new Map<number, HTMLDivElement>();
const tabMap = new Map<number, HTMLDivElement>();

const forceMse = /(?:^|[?#&])mse=1(?:$|[&#])/.test(L.search + L.hash);
let ws: WebSocket | null = null, tok = parseTokenFragment(L.hash) || '', profs: string[] = [], mode = '';
let dec: DecoderPool | null = null;
let vpTm: any = 0, ntTm: any = 0, lastVpKey = '', prevEff = 1, lastWheelAt = 0;
let appList: AppListMsg | null = null, appReq = false, launchPend = false;
let launchMsg = '', launchOk: boolean | null = null;
const launching = new Map<string, any>();

if (tok) history.replaceState(null, '', L.pathname + L.search);

const vp = () => ({ w: wsEl.clientWidth, h: wsEl.clientHeight });
const send = (m?: ControlMessage | null) => { if (m && ws?.readyState === 1) ws.send(JSON.stringify(m)); };
const wc = (winId: number, op: 'focus' | 'close', x?: object) => send({ t: 'win_ctrl', winId, op, ...x } as ControlMessage);
const isOk = () => sess._state === 'connected';
const hasVp = () => sessionHasFeature(sess, 'viewport') || sessionHasFeature(sess, 'active-set');
const hasLauncher = () => sessionHasFeature(sess, 'launcher') || appList != null;
const draw = (t: LayoutTile, r = colsMap.get(t.winId)) =>
  r && t.streamId > 0 && t.w > 0 && t.h > 0 && renderTile(t.streamId, t, r.firstChild as HTMLCanvasElement);

const hud = () => {
  const s = sess._state, ok = isOk();
  sessionRoll(sess, now());
  st.style.color = ok ? '#2c5' : s === 'error' ? '#f55' : '#fa0';
  tx(st, ok ? sess._emitter || 'OK' : sess._err || s);
  tx(ss, ok ? `${mode} ${sess._fps}fps ${sess._lat / 1e3 | 0}ms ${sess._rtt}ms ${sess._profile}` : mode);
};

// Dynamic viewport reporting (debounced + deduplicated)
const flushVp = () => {
  vpTm = 0;
  if (!isOk() || !hasVp()) return;
  const v = vp();
  if (v.w < 1 || v.h < 1) return;
  const dpr = W.devicePixelRatio || 1;
  const cols = getEffectiveCols(lay, v), visible = getVisibleWinIds(lay, v);
  const key = `${v.w},${v.h},${dpr},${cols},${visible.join('.')}`;
  if (key === lastVpKey) return;
  lastVpKey = key;
  send({ t: 'viewport', w: v.w, h: v.h, dpr, cols, visible });
};
const schedVp = (ms: number) => { clearTimeout(vpTm); vpTm = setTimeout(flushVp, ms); };

// Shared launcher panel for both 0-window empty state (#em) and '+' drawer overlay (#dr)
const reqApps = () => {
  if (!isOk() || !hasLauncher()) return;
  appReq = true;
  send({ t: 'app_list_req' });
  syncLaunchers();
};

const createLauncherPanel = (root: HTMLElement, isDrawer: boolean) => {
  const pnl = mk('div', 'pnl'), row = mk('div', 'row');
  row.append(mk('b', '', isDrawer ? 'Launch App' : 'Aquicast'));
  const bRef = btn(row, 'Refresh', () => { launchMsg = ''; launchOk = null; reqApps(); });
  if (isDrawer) btn(row, '×', () => closeDrawer());
  const inp = mk('input', 'inp'); inp.type = 'search'; inp.placeholder = 'Filter apps…';
  const msgEl = mk('p', 'msg'), listEl = mk('div', 'list'), stEl = mk('div', 'st');
  pnl.append(row, inp, msgEl, listEl, stEl);
  root.append(pnl);

  const renderList = () => {
    const lo = (s: string) => s.toLowerCase(), q = lo(inp.value.trim());
    const apps = (appList?.apps ?? []).filter((a) => !q || lo(a.name).includes(q) || lo(a.instName).includes(q) || lo(a.appKey).includes(q));
    tx(listEl, '');
    if (!apps.length && q) { listEl.append(mk('p', 'msg', 'No matching apps.')); return; }
    for (const a of apps) {
      const k = a.instId + '\0' + a.appKey, b = mk('button', 'app');
      b.disabled = launching.has(k);
      b.append(mk('span', '', a.name || a.appKey), mk('span', 'tag', a.instName || a.instId));
      b.onclick = () => {
        if (launching.has(k)) return;
        launching.set(k, setTimeout(() => { launching.delete(k); syncLaunchers(); }, 4000));
        launchPend = true; launchOk = null; launchMsg = `Launching ${a.name || a.appKey}…`;
        send({ t: 'app_launch', instId: a.instId, appKey: a.appKey });
        syncLaunchers();
      };
      listEl.append(b);
    }
  };
  on(inp, 'input', renderList);

  const update = () => {
    const ok = isOk(), feat = hasLauncher(), pre = isDrawer ? '' : 'Connected (0 windows) — ';
    const hasApps = ok && feat && appList?.enabled === true && (appList.apps.length > 0);
    bRef.hidden = !(ok && feat);
    inp.hidden = listEl.hidden = !hasApps;
    msgEl.hidden = hasApps;

    if (!ok) tx(msgEl, 'Not connected.');
    else if (!feat || (appList && !appList.enabled)) {
      tx(msgEl, (isDrawer ? 'LAN Remote Launch is disabled — enable it' : pre + 'Open a Linux app on Oronix, or enable LAN Remote Launch') + ' in Oronix Settings → Aquicast.');
    } else if (!appList) tx(msgEl, (appReq ? '' : pre) + 'Loading apps…');
    else if (!appList.apps.length) {
      tx(msgEl, (isDrawer ? 'No launchable apps found — s' : pre + 'S') + 'tart a Linux instance or open an app on Oronix.');
    } else renderList();

    tx(stEl, launchMsg || (appList && !appList.enabled && appList.reason ? appList.reason : ''));
    tog(stEl, 'ok', launchOk === true);
    tog(stEl, 'er', launchOk === false);
  };

  return { _upd: update, _foc: () => { if (!inp.hidden) inp.focus(); }, _clr: () => { inp.value = ''; } };
};

const emPanel = createLauncherPanel(emEl, false);
const drPanel = createLauncherPanel(drEl, true);
const syncLaunchers = () => { if (!emEl.hidden) emPanel._upd(); if (!drEl.hidden) drPanel._upd(); };

const winCv = (id: number | null) => (id != null ? colsMap.get(id)?.firstChild as HTMLCanvasElement | null : null);
const visKey = (v = vp()) => getVisibleWinIds(lay, v).join(',');
const syncLockUi = () => {
  syncPointerLock(lay);
  const fid = getFocusedWinId(lay), ff = fid != null ? lay._wins.get(fid) : undefined;
  const want = isOk() && !!ff?.ptrLocked && ff.streamId > 0 && typeof winCv(fid)?.requestPointerLock === 'function';
  const isLocked = fid != null && getLockedWinId() === fid;
  bLock.hidden = !want;
  if (want) {
    tx(bLock, isLocked ? 'Locked' : 'Lock');
    tog(bLock, 'on', isLocked);
    tog(bLock, 'warn', !isLocked);
    bLock.title = (isLocked ? 'Mouse locked' : 'Click to lock mouse') + ' (Esc to release)';
  }
  plEl.hidden = !(want && !isLocked && !isPointerLockDenied(fid!) && !isInputBlocked());
};

const notify = (msg: string, kind: '' | 'ok' | 'er' = '', ms = 2500) => {
  clearTimeout(ntTm); ntTm = 0;
  if (!msg) { ntEl.hidden = true; return; }
  tx(ntEl, msg);
  tog(ntEl, 'ok', kind === 'ok');
  tog(ntEl, 'er', kind === 'er');
  ntEl.hidden = false;
  if (ms > 0) ntTm = setTimeout(() => { ntEl.hidden = true; }, ms);
};

const hideDrawer = () => { drEl.hidden = true; tog(bApp, 'on', false); launchPend = false; drPanel._clr(); };
const closeDrawer = () => { hideDrawer(); syncLockUi(); focusIme(); };
const openDrawer = () => {
  closeModal(false);
  drEl.hidden = false; tog(bApp, 'on', true);
  pauseInput(); syncLockUi();
  if (isOk() && hasLauncher()) reqApps();
  drPanel._upd(); drPanel._foc();
};
const showAuth = (err?: unknown) => {
  tx(ae, typeof err === 'string' ? err : ''); au.hidden = false;
  closeModal(false); hideDrawer(); pauseInput(); syncLockUi(); at.focus();
};

const syncView = () => {
  const v = vp(), eff = getEffectiveCols(lay, v);
  prevEff = eff;
  clampScroll(lay, v);
  const fid = getFocusedWinId(lay), visSet = new Set(getVisibleWinIds(lay, v));

  tog(trEl, 'c2', eff === 2);
  trEl.style.transform = `translateX(-${lay._scrollIdx * (100 / eff)}%)`;
  colsMap.forEach((el, id) => tog(el, 'f', id === fid));
  tog(bCols, 'on', lay._cols === 2);

  // Sync top-bar window tab pills in column order
  tabMap.forEach((el, id) => { if (!lay._wins.has(id)) el.remove(), tabMap.delete(id); });
  for (const f of getOrderedWindows(lay)) {
    let p = tabMap.get(f.winId);
    if (!p) {
      p = mk('div', 'tab'); (p as any)._id = f.winId;
      p.innerHTML = '<span></span><a title="Close">×</a>';
      tabsEl.append(p); tabMap.set(f.winId, p);
    }
    tx(p.firstChild!, f.title || f.appId || '#' + f.winId);
    tog(p, 'f', f.winId === fid);
    tog(p, 'v', f.winId !== fid && visSet.has(f.winId));
  }
  if (fid != null) { try { tabMap.get(fid)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {} }

  // 0-window empty state (never leave #w solid black when connected with 0 windows)
  const showEmpty = isOk() && !lay._wins.size;
  emEl.hidden = !showEmpty;
  if (showEmpty) { blurIme(); emPanel._upd(); }
  syncLockUi();
};

const focWin = (winId: number) => {
  if (!lay._wins.has(winId)) return;
  const v = vp(), prevVis = visKey(v), prevFid = getFocusedWinId(lay);
  if (prevFid != null && prevFid !== winId) { blurIme(prevFid); releaseAllKeys(prevFid); }
  focusWindow(lay, winId, v);
  syncView();
  wc(winId, 'focus', { focused: true });
  if (visKey(v) !== prevVis) schedVp(50);
  focusIme();
};

const stepScroll = (dir: number) => {
  const t = now();
  if (t - lastWheelAt < 120) return;
  lastWheelAt = t;
  const v = vp();
  if (!scrollColumns(lay, dir, v)) return;
  const vis = getVisibleWinIds(lay, v), fid = getFocusedWinId(lay);
  if (vis.length && (fid == null || !vis.includes(fid))) {
    const next = dir > 0 ? vis[vis.length - 1] : vis[0];
    if (fid != null) { blurIme(fid); releaseAllKeys(fid); }
    else releaseAllKeys();
    focusWindow(lay, next, v);
    wc(next, 'focus', { focused: true });
  }
  syncView();
  schedVp(50);
  focusIme();
};

const stepFocus = (dir: number) => {
  const ord = lay._order;
  if (ord.length < 2) return;
  const fid = getFocusedWinId(lay), cur = fid != null ? ord.indexOf(fid) : 0;
  const nextId = ord[Math.max(0, Math.min(ord.length - 1, cur + dir))];
  if (nextId !== fid) focWin(nextId);
};

const isInputBlocked = () => !au.hidden || !drEl.hidden || !emEl.hidden || isModalOpen();
initInput(send, lay, focWin, isInputBlocked, stepFocus, stepScroll, wsEl, imeEl, mb, syncLockUi);
if (nav.maxTouchPoints) mb.hidden = false;

// Top bar mousedown must not steal focus from #i; tab strip clicks focus/close, wheel scrolls columns
on($('b'), 'mousedown', pd);
on(tabsEl, 'click', (e: MouseEvent) => {
  const t = e.target as HTMLElement, p = t.closest<HTMLElement>('.tab');
  if (!p) return;
  const id: number = (p as any)._id;
  if (t.tagName === 'A') e.stopPropagation(), wc(id, 'close'), focusIme();
  else focWin(id);
});
on(tabsEl, 'wheel', (e: WheelEvent) => {
  pd(e);
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (d) stepScroll(d > 0 ? 1 : -1);
}, { passive: false });

// Drawer backdrop click & Escape key to close
on(drEl, 'click', (e: MouseEvent) => { if (e.target === drEl) closeDrawer(); });
on(W, 'keydown', (e: KeyboardEvent) => { if (!drEl.hidden && e.key === 'Escape') pd(e), closeDrawer(); });

const onFrame = (sid: number, f: FrameSource, ptsUs: number) => {
  uploadFrame(sid, f);
  resolveLayoutForFrame(lay, sid, ptsUs)?.tiles.forEach((t) => t.streamId === sid && draw(t));
};
const onKey = (sid: number, r: string) => send(sessionRequestKeyframe(sess, sid, r, now()));
const onQ = (id: number, q: number) => sessionReportQueue(sess, id, q, now());

const clrApps = () => { appList = null; appReq = launchPend = false; launchMsg = ''; launchOk = null; };
const resetUi = () => {
  exitPointerLock(); clearPointerLockState(); clearDropState(); clearRemoteClipboardImg(); closeModal(false);
};
const connect = () => {
  if (!tok) return showAuth();
  if (ws) { ws.onclose = null; ws.close(); resetUi(); }
  au.hidden = true; sessionBeginConnect(sess); syncLockUi(); hud();

  const sock = ws = new WebSocket('ws' + L.origin.slice(4) + '/ws');
  sock.binaryType = 'arraybuffer';

  sock.onopen = () => {
    const v = vp();
    send(sessionOnOpen(sess, tok, {
      profiles: profs, maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      vw: v.w, vh: v.h, dpr: W.devicePixelRatio || 1,
    }, now()));
  };
  sock.onmessage = (ev) => {
    const t0 = now();
    if (typeof ev.data === 'string') {
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      send(sessionOnControl(sess, msg, t0).reply);
      if (msg.t === 'server_hello' && isOk()) {
        clrApps(); lastVpKey = '';
        if (hasLauncher() && !lay._wins.size) reqApps();
        syncView();
        if (lay._wins.size) focusIme();
        schedVp(50);
      } else if (msg.t === 'layout') {
        const v = vp(), prevN = lay._wins.size, prevVis = visKey(v), prevFid = getFocusedWinId(lay);
        const added = commitLayout(lay, msg, v);
        const nextFid = getFocusedWinId(lay);
        if (prevFid != null && prevFid !== nextFid) { blurIme(prevFid); releaseAllKeys(prevFid); }
        dec!.sync(msg.streams);
        colsMap.forEach((r, id) => { if (!lay._wins.has(id)) { if (r.classList.contains('drop')) clearDropState(false); r.remove(); colsMap.delete(id); } });
        for (const id of lay._order) {
          if (!colsMap.has(id)) {
            const r = mk('div', 'c'); (r as any)._id = id;
            r.append(mk('canvas'));
            trEl.append(r); colsMap.set(id, r);
          }
        }
        for (const t of msg.tiles) draw(t);
        if (added.length) {
          if (nextFid != null && !msg.tiles.find((t) => t.winId === nextFid)?.focused) wc(nextFid, 'focus', { focused: true });
          if (!drEl.hidden && launchPend) closeDrawer();
          launchPend = false;
        }
        if (!lay._wins.size && isOk() && hasLauncher() && (prevN > 0 || !appReq)) reqApps();
        syncView();
        if (lay._wins.size && (!prevN || prevFid !== nextFid)) focusIme();
        if (visKey() !== prevVis || added.length || prevN !== lay._wins.size) schedVp(50);
      } else if (msg.t === 'win_meta') {
        applyWinMeta(lay, msg) && syncView();
      } else if (msg.t === 'app_list') {
        if (appList && appList.enabled !== msg.enabled) launchMsg = '', launchOk = null;
        appList = msg; appReq = true;
        syncLaunchers();
        if (!drEl.hidden) drPanel._foc();
      } else if (msg.t === 'app_launch_ack') {
        const k = msg.instId + '\0' + msg.appKey;
        clearTimeout(launching.get(k)); launching.delete(k);
        const nm = appList?.apps.find((a) => a.instId === msg.instId && a.appKey === msg.appKey)?.name || msg.appKey;
        launchOk = msg.ok;
        launchMsg = msg.msg || (msg.ok ? `Launched ${nm}` : `Launch failed: ${nm}`);
        if (!msg.ok) launchPend = false;
        syncLaunchers();
      } else if (msg.t === 'clipboard') {
        onRemoteClipboard(msg);
      } else if (msg.t === 'clipboard_img') {
        onRemoteClipboardImg(msg);
      }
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
    ws = null; clearTimeout(vpTm); vpTm = 0; lastVpKey = '';
    launching.forEach((id) => clearTimeout(id)); launching.clear();
    clrApps(); resetUi();
    blurIme(); releaseAllKeys(); dec?.closeAll();
    tx(trEl, ''); colsMap.clear(); tx(tabsEl, ''); tabMap.clear();
    resetLayout(lay); emEl.hidden = true; closeDrawer();
    sessionOnClose(sess, c, ev.reason); syncLockUi(); hud();
    if (c === WS_CLOSE_AUTH_FAILED) showAuth('Auth');
    else if (c < WS_CLOSE_AUTH_FAILED) setTimeout(() => !ws && connect(), 2000);
  };
};

const addB = (lb: string, fn: () => void, tip?: string) => {
  const b = btn(actEl, lb, () => { b.blur(); fn(); });
  if (tip) b.title = tip;
  return b;
};
const bLock = addB('Lock', () => {
  if (getLockedWinId() > 0) exitPointerLock();
  else { const fid = getFocusedWinId(lay), cv = winCv(fid); if (fid != null && cv) requestWinPointerLock(cv, fid); }
});
bLock.hidden = true;
const bCols = addB('1|2', () => {
  setColumnMode(lay, lay._cols === 1 ? 2 : 1, vp());
  syncView();
  schedVp(50);
  focusIme();
}, 'Toggle 1 / 2 columns');
const bApp = addB('+', () => (drEl.hidden ? openDrawer() : closeDrawer()), 'Apps');
const bFull = addB('Full', () => {
  const p = fs() ? D.exitFullscreen?.() : D.body.requestFullscreen?.();
  if (p?.then) p.catch(noop).finally(() => focusIme());
  else focusIme();
});
addB('Paste', () => { void pasteClipboard(); });
const bCopy = addB('Copy', () => { void copyClipboard(); }, 'Copy');
initTransfer({
  getToken: () => tok,
  isConnected: isOk,
  hasFeature: (f) => sessionHasFeature(sess, f),
  onNotify: notify,
  modalEl: mdEl,
  onModalChange: (open) => {
    if (open && !drEl.hidden) hideDrawer();
    syncLockUi();
  },
  onClipState: (img) => {
    tx(bCopy, img ? 'Copy*' : 'Copy');
    tog(bCopy, 'on', !!img);
    bCopy.title = img ? `Copy image (${formatBytes(img.size)})` : 'Copy';
  },
});
const bIme = addB('IME', () => {
  const show = !bIme.classList.contains('on');
  mb.hidden = !show;
  tog(bIme, 'on', show);
  show ? focusIme(true) : isTouchInput() ? blurIme() : focusIme();
});
addB('Key', showAuth);

on(D, 'fullscreenchange', () => { setKeyboardLock(tog(bFull, 'on', !!fs())); focusIme(); });
on(D, 'visibilitychange', () => {
  if (D.hidden) exitPointerLock(), releaseAllKeys();
  else {
    if (isOk()) dec?.recoverAll('vis');
    focusIme();
  }
  syncLockUi();
});
const onResize = () => {
  const v = vp(), eff = getEffectiveCols(lay, v), fid = getFocusedWinId(lay);
  if (eff !== prevEff && fid != null) scrollToWindow(lay, fid, v);
  else clampScroll(lay, v);
  syncView();
  schedVp(200);
};
on(W, 'resize', onResize);
if (typeof ResizeObserver === 'function') new ResizeObserver(onResize).observe(wsEl);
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
