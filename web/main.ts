// Aquicast v1.2 Web Client entry point: Niri horizontal scrolling columns (Hub),
// VR 1-to-N independent single-window fan-out (#win=auto|<id>), modal child stack routing,
// dynamic viewport sizing, Mode 3 offscreen culling, allowlisted app launcher, and transfer side-channels.

import {
  buildCleanHash, buildWindowLaunchUrl, createFanoutState, fanoutMarkAwaitLaunch,
  fanoutOnDisconnect, fanoutOnLayout, fanoutPinWindow, fanoutSetAuto, fanoutSetWorkspace,
  getFanoutActiveWinId, getFanoutPinHint, getFanoutVisibleWinIds, getModalParentTitle,
  getOrCreateClientId, type FanoutLayoutResult,
} from './core/fanout.ts';
import {
  applyWinMeta, clampScroll, commitLayout, createLayoutState, focusWindow,
  getEffectiveCols, getFocusedWinId, getLatestLayout, getOrderedWindows, getTile, getVisibleWinIds,
  recordFramePts, resetLayout, resolveLayoutForFrame, scrollColumns,
  scrollToWindow, setColumnMode,
} from './core/layout.ts';
import {
  BASELINE_PROFILE, decodeVideoPacket, formatBytes, parseLaunchFragment, parseServerMessage,
  WS_CLOSE_AUTH_FAILED, WS_CLOSE_MAX_CLIENTS,
  type AppListMsg, type ControlMessage, type LayoutTile,
} from './core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionHasFeature, sessionOnClose, sessionOnControl,
  sessionOnOpen, sessionRecordFrame, sessionReportQueue, sessionRequestKeyframe, sessionRoll,
  sessionSyncCodec, sessionTick,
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
const [st, ss, wtEl, wtnEl, wtdEl, tabsEl, actEl, wsEl, trEl, plEl, evEl, ntEl, emEl, mb, imeEl, drEl, swEl, mdEl, limEl, au, fm, at, ae] =
  's t wt wtn wtd tabs act w tr pl ev nt em m i dr sw md lim a f k e'.split(' ').map($) as any;

const sess = createSession(), lay = createLayoutState();
const colsMap = new Map<number, HTMLDivElement>();
const tabMap = new Map<number, HTMLDivElement>();

const cid = getOrCreateClientId(undefined, W);
const initFrag = parseLaunchFragment(L.hash);
const forceMse = /(?:^|[?#&])mse=1(?:$|[&#])/.test(L.search + L.hash);
const hashMse = /(?:^|[#&])mse=1(?:$|[&#])/.test(L.hash);
const fanout = createFanoutState(initFrag.win);
let ws: WebSocket | null = null, tok = initFrag.token || '', profs: string[] = [], mode = '';
let dec: DecoderPool | null = null;
let vpTm: any = 0, ntTm: any = 0, awaitTm: any = 0, lastVpKey = '', prevEff = 1, lastWheelAt = 0;
let appList: AppListMsg | null = null, appReq = false, launchPend = false;
let launchMsg = '', launchOk: boolean | null = null;
const launching = new Map<string, any>();

if (initFrag.token || /(?:^|[#&])token=/.test(L.hash)) {
  history.replaceState(null, '', L.pathname + L.search + initFrag.cleanHash);
}

const vp = () => ({ w: wsEl.clientWidth, h: wsEl.clientHeight });
const send = (m?: ControlMessage | null) => { if (m && ws?.readyState === 1) ws.send(JSON.stringify(m)); };
const wc = (winId: number, op: 'focus' | 'close', x?: object) => send({ t: 'win_ctrl', winId, op, ...x } as ControlMessage);
const isOk = () => sess._state === 'connected';
const hasVp = () => sessionHasFeature(sess, 'viewport') || sessionHasFeature(sess, 'active-set') || sessionHasFeature(sess, 'fanout');
const hasLauncher = () => sessionHasFeature(sess, 'launcher') || appList != null;
const activeWinId = () => (fanout.mode === 'window' ? getFanoutActiveWinId(fanout) : getFocusedWinId(lay));
const draw = (t: LayoutTile, r = colsMap.get(t.winId)) =>
  r && t.streamId > 0 && t.w > 0 && t.h > 0 && renderTile(t.streamId, t, r.firstChild as HTMLCanvasElement);

const syncUrlHash = () => {
  const win = fanout.mode === 'window' ? (fanout.pinnedWinId ?? fanout.launchTarget) : null;
  const h = buildCleanHash(win, hashMse);
  if (L.hash !== h) history.replaceState(null, '', L.pathname + L.search + h);
};

const hud = () => {
  const s = sess._state, ok = isOk();
  sessionRoll(sess, now());
  st.style.color = ok ? '#2c5' : s === 'error' ? '#f55' : '#fa0';
  tx(st, ok ? (fanout.mode === 'window' ? '●' : (sess._emitter || 'OK')) : sess._err || s);
  const info = ok ? `${mode} ${sess._fps}fps ${sess._lat / 1e3 | 0}ms ${sess._rtt}ms ${sess._profile}` : mode;
  tx(ss, info);
  st.title = ok ? `${sess._emitter || 'OK'} · ${info}` : (sess._err || s);
};

// Dynamic viewport reporting (debounced + deduplicated, includes mode)
const flushVp = () => {
  vpTm = 0;
  if (!isOk() || !hasVp()) return;
  const v = vp();
  if (v.w < 1 || v.h < 1) return;
  const dpr = W.devicePixelRatio || 1;
  const isWin = fanout.mode === 'window';
  const cols: 1 | 2 = isWin ? 1 : getEffectiveCols(lay, v);
  const visible = isWin ? getFanoutVisibleWinIds(fanout) : getVisibleWinIds(lay, v);
  const m = fanout.mode;
  const key = `${m},${v.w},${v.h},${dpr},${cols},${visible.join('.')}`;
  if (key === lastVpKey) return;
  lastVpKey = key;
  send({ t: 'viewport', w: v.w, h: v.h, dpr, cols, visible, mode: m });
};
const schedVp = (ms: number) => { clearTimeout(vpTm); vpTm = setTimeout(flushVp, ms); };

const notify = (msg: string, kind: '' | 'ok' | 'er' = '', ms = 2500) => {
  clearTimeout(ntTm); ntTm = 0;
  if (!msg) { ntEl.hidden = true; return; }
  tx(ntEl, msg);
  tog(ntEl, 'ok', kind === 'ok');
  tog(ntEl, 'er', kind === 'er');
  ntEl.hidden = false;
  if (ms > 0) ntTm = setTimeout(() => { ntEl.hidden = true; }, ms);
};

const popOutWin = (win: 'auto' | number) => {
  const url = buildWindowLaunchUrl(L.origin, L.pathname, tok, win, forceMse);
  const w = W.open(url, '_blank', 'popup,width=1280,height=800');
  if (!w) notify('Popup blocked — allow popups or copy Auto-Window URL', 'er', 3500);
};

const copyAutoWinUrl = async () => {
  const url = buildWindowLaunchUrl(L.origin, L.pathname, tok, 'auto', forceMse);
  let copied = false;
  if (W.isSecureContext && nav.clipboard?.writeText) {
    try { await nav.clipboard.writeText(url); copied = true; } catch {}
  }
  if (!copied) {
    try {
      const ta = mk('textarea'); ta.value = url; ta.style.cssText = 'position:fixed;opacity:0';
      D.body.append(ta); ta.select(); copied = D.execCommand('copy'); ta.remove();
    } catch {}
  }
  if (copied) notify('Copied Auto-Window URL', 'ok');
  else { try { prompt('Copy Auto-Window URL:', url); } catch {} notify('Copy URL from prompt', '', 3000); }
  focusIme();
};

// Shared launcher panel for 0-window / win=auto pick state (#em) and '+' drawer overlay (#dr)
const reqApps = () => {
  if (!isOk() || !hasLauncher()) return;
  appReq = true;
  send({ t: 'app_list_req' });
  syncLaunchers();
};

const createLauncherPanel = (root: HTMLElement, isDrawer: boolean) => {
  const pnl = mk('div', 'pnl'), row = mk('div', 'row');
  const titleEl = mk('b', '', isDrawer ? 'Launch App' : 'Aquicast');
  row.append(titleEl);
  const bHub = !isDrawer ? btn(row, 'Switch to Hub', () => switchToHub()) : null;
  if (bHub) bHub.hidden = true;
  const bRef = btn(row, 'Refresh', () => { launchMsg = ''; launchOk = null; reqApps(); });
  if (isDrawer) btn(row, '×', () => closeDrawer());

  const hubRow = isDrawer ? mk('div', 'row') : null;
  if (hubRow) {
    btn(hubRow, '+Win', () => { closeDrawer(); popOutWin('auto'); });
    btn(hubRow, 'Copy Auto-Window URL', () => { void copyAutoWinUrl(); });
  }

  const pickSec = !isDrawer ? mk('div', 'list') : null;
  const pickLbl = !isDrawer ? mk('div', 'sub', 'Open Windows') : null;
  const launchLbl = !isDrawer ? mk('div', 'sub', 'Launch App') : null;
  if (pickSec) pickSec.style.maxHeight = '140px';

  const inp = mk('input', 'inp'); inp.type = 'search'; inp.placeholder = 'Filter apps…';
  const msgEl = mk('p', 'msg'), listEl = mk('div', 'list'), stEl = mk('div', 'st');
  pnl.append(row);
  if (hubRow) pnl.append(hubRow);
  if (pickLbl && pickSec && launchLbl) pnl.append(pickLbl, pickSec, launchLbl);
  pnl.append(inp, msgEl, listEl, stEl);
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
        if (fanout.mode === 'window') {
          fanoutMarkAwaitLaunch(fanout, true);
          clearTimeout(awaitTm);
          awaitTm = setTimeout(() => fanoutMarkAwaitLaunch(fanout, false), 30000);
        }
        send({ t: 'app_launch', instId: a.instId, appKey: a.appKey });
        syncLaunchers();
      };
      listEl.append(b);
    }
  };
  on(inp, 'input', renderList);

  const update = () => {
    const ok = isOk(), feat = hasLauncher(), isPick = !isDrawer && fanout.mode === 'window' && fanout.status === 'pick';
    const pre = isDrawer || isPick ? '' : 'Connected (0 windows) — ';
    const hasApps = ok && feat && appList?.enabled === true && (appList.apps.length > 0);
    tx(titleEl, isDrawer ? 'Launch App' : isPick ? 'Pick Window' : 'Aquicast');
    if (bHub) bHub.hidden = !isPick;
    if (hubRow) hubRow.hidden = fanout.mode === 'window';

    if (pickSec && pickLbl && launchLbl) {
      const wins = isPick ? getOrderedWindows(lay) : [];
      const showPickWins = isPick && wins.length > 0;
      pickLbl.hidden = pickSec.hidden = !showPickWins;
      launchLbl.hidden = !isPick;
      if (showPickWins) {
        tx(pickSec, '');
        for (const f of wins) {
          const b = mk('button', 'app');
          b.append(mk('span', '', f.title || f.appId || '#' + f.winId));
          if (f.claimed) b.append(mk('span', 'tag inuse', 'in use'));
          b.onclick = () => pinAndFocus(f.winId);
          pickSec.append(b);
        }
      }
    }

    bRef.hidden = !(ok && feat);
    inp.hidden = listEl.hidden = !hasApps;
    msgEl.hidden = hasApps;

    if (!ok) tx(msgEl, 'Not connected.');
    else if (!feat || (appList && !appList.enabled)) {
      tx(msgEl, (isDrawer || isPick ? 'LAN Remote Launch is disabled — enable it' : pre + 'Open a Linux app on Oronix, or enable LAN Remote Launch') + ' in Oronix Settings → Aquicast.');
    } else if (!appList) tx(msgEl, (appReq ? '' : pre) + 'Loading apps…');
    else if (!appList.apps.length) {
      tx(msgEl, (isDrawer || isPick ? 'No launchable apps found — s' : pre + 'S') + 'tart a Linux instance or open an app on Oronix.');
    } else renderList();

    tx(stEl, launchMsg || (appList && !appList.enabled && appList.reason ? appList.reason : ''));
    tog(stEl, 'ok', launchOk === true);
    tog(stEl, 'er', launchOk === false);
  };

  return { _el: pnl, _upd: update, _foc: () => { if (!inp.hidden) inp.focus(); }, _clr: () => { inp.value = ''; } };
};

const emPanel = createLauncherPanel(emEl, false);
const emClosedBox = mk('div', 'pnl');
{
  const row = mk('div', 'row'), acts = mk('div', 'row');
  row.append(mk('b', '', 'Window closed'));
  btn(acts, 'Pick another window', () => openSwitch());
  btn(acts, 'Launch App', () => openDrawer());
  btn(acts, 'Close tab', () => { W.close(); notify('Close this browser tab if still open', '', 3000); });
  emClosedBox.append(row, mk('p', 'msg', 'The pinned window has closed. Pick another window, launch a new app, or close this tab.'), acts);
  emClosedBox.hidden = true;
}
emEl.append(emClosedBox);
const drPanel = createLauncherPanel(drEl, true);
const syncLaunchers = () => { if (!emEl.hidden && !emPanel._el.hidden) emPanel._upd(); if (!drEl.hidden) drPanel._upd(); };

const winCv = (id: number | null) => (id != null ? colsMap.get(id)?.firstChild as HTMLCanvasElement | null : null);
const visKey = (v = vp()) => (fanout.mode === 'window' ? getFanoutVisibleWinIds(fanout) : getVisibleWinIds(lay, v)).join(',');
const syncLockUi = () => {
  syncPointerLock(lay);
  const fid = activeWinId(), ff = fid != null ? lay._wins.get(fid) : undefined;
  const want = isOk() && !!ff?.ptrLocked && ff.streamId > 0 && typeof winCv(fid)?.requestPointerLock === 'function';
  const isLocked = fid != null && getLockedWinId() === fid;
  bLock.hidden = !want;
  if (want) {
    tx(bLock, isLocked ? 'Locked' : 'Lock');
    tog(bLock, 'on', isLocked);
    tog(bLock, 'warn', !isLocked);
    bLock.title = (isLocked ? 'Mouse locked' : 'Click to lock mouse') + ' (Esc to release)';
  }
  const blk = isInputBlocked();
  plEl.hidden = !(want && !isLocked && !isPointerLockDenied(fid!) && !blk);
  evEl.hidden = !(isOk() && fanout.mode === 'window' && fanout.status === 'active' && fanout.evicted && fid != null && !blk);
};

const hideLimit = () => { limEl.hidden = true; };
const showLimit = () => {
  closeModal(false); hideDrawer(); hideSwitch(); pauseInput();
  tx(limEl, '');
  const pnl = mk('div', 'pnl'), row = mk('div', 'row'), acts = mk('div', 'row');
  row.append(mk('b', '', 'Session limit reached (4/4)'));
  pnl.append(row, mk('p', 'msg', 'Close another Aquicast browser window, then click Retry.'), acts);
  const bRetry = btn(acts, 'Retry', () => { hideLimit(); connect(); });
  bRetry.className = 'on';
  limEl.append(pnl);
  limEl.hidden = false;
  syncLockUi();
  bRetry.focus();
};

const hideSwitch = () => { swEl.hidden = true; tog(bSwitch, 'on', false); };
const closeSwitch = () => { hideSwitch(); syncLockUi(); if (activeWinId() != null) focusIme(); };
const renderSwitch = () => {
  tx(swEl, '');
  const pnl = mk('div', 'pnl'), row = mk('div', 'row'), acts = mk('div', 'row'), list = mk('div', 'list');
  row.append(mk('b', '', 'Switch Window'));
  btn(row, '×', closeSwitch);
  btn(acts, 'Switch to Hub', () => { hideSwitch(); switchToHub(); });
  btn(acts, 'Launch App', () => { hideSwitch(); openDrawer(); });
  const wins = getOrderedWindows(lay);
  if (!wins.length) list.append(mk('p', 'msg', 'No open windows.'));
  else for (const f of wins) {
    const b = mk('button', 'app');
    b.append(mk('span', '', f.title || f.appId || '#' + f.winId));
    if (f.winId === fanout.pinnedWinId && fanout.status === 'active') b.append(mk('span', 'tag cur', 'current'));
    else if (f.claimed) b.append(mk('span', 'tag inuse', 'in use'));
    b.onclick = () => { hideSwitch(); pinAndFocus(f.winId); };
    list.append(b);
  }
  pnl.append(row, acts, list);
  swEl.append(pnl);
};
const openSwitch = () => {
  closeModal(false); hideDrawer();
  swEl.hidden = false; tog(bSwitch, 'on', true);
  pauseInput(); syncLockUi();
  renderSwitch();
};

const hideDrawer = () => { drEl.hidden = true; tog(bApp, 'on', false); launchPend = false; drPanel._clr(); };
const closeDrawer = () => { hideDrawer(); syncLockUi(); if (activeWinId() != null) focusIme(); };
const openDrawer = () => {
  closeModal(false); hideSwitch();
  drEl.hidden = false; tog(bApp, 'on', true);
  pauseInput(); syncLockUi();
  if (isOk() && hasLauncher()) reqApps();
  drPanel._upd(); drPanel._foc();
};
const showAuth = (err?: unknown) => {
  tx(ae, typeof err === 'string' ? err : ''); au.hidden = false;
  closeModal(false); hideDrawer(); hideSwitch(); hideLimit(); pauseInput(); syncLockUi(); at.focus();
};

const syncView = () => {
  const isWin = fanout.mode === 'window';
  const v = vp(), eff = isWin ? 1 : getEffectiveCols(lay, v);
  prevEff = eff;
  if (!isWin) clampScroll(lay, v);

  tabsEl.hidden = isWin;
  wtEl.hidden = !isWin;
  ss.hidden = isWin;
  bCols.hidden = isWin;
  bApp.hidden = isWin;
  bNewWin.hidden = isWin;
  bFull.hidden = isWin;
  bKey.hidden = isWin;
  bSwitch.hidden = !isWin;
  bCloseWin.hidden = !isWin;

  const aw = isWin ? getFanoutActiveWinId(fanout) : null;
  const fid = isWin ? aw : getFocusedWinId(lay);

  if (isWin) {
    tog(trEl, 'c2', false);
    trEl.style.transform = '';
    colsMap.forEach((el, id) => { el.hidden = id !== aw; tog(el, 'f', id === aw); });
    const af = aw != null ? lay._wins.get(aw) : undefined;
    const title = af ? (af.title || af.appId || '#' + aw)
      : fanout.status === 'closed' ? 'Window closed'
      : fanout.status === 'pick' ? 'Pick window'
      : 'Aquicast';
    tx(wtnEl, title);
    D.title = af ? `${title} · Aquicast` : 'Aquicast';
    const mp = getModalParentTitle(fanout, lay._wins);
    wtdEl.hidden = !mp;
    if (mp) tx(wtdEl, `Dialog for ${mp}`);
    bCloseWin.disabled = aw == null;

    const showPick = isOk() && fanout.status === 'pick';
    const showClosed = isOk() && fanout.status === 'closed';
    emEl.hidden = !(showPick || showClosed);
    emPanel._el.hidden = !showPick;
    emClosedBox.hidden = !showClosed;
    if (showPick) { blurIme(); emPanel._upd(); }
    if (showClosed) blurIme();
    if (!swEl.hidden) renderSwitch();
  } else {
    D.title = 'Aquicast';
    const visSet = new Set(getVisibleWinIds(lay, v));
    tog(trEl, 'c2', eff === 2);
    trEl.style.transform = `translateX(-${lay._scrollIdx * (100 / eff)}%)`;
    colsMap.forEach((el, id) => { el.hidden = false; tog(el, 'f', id === fid); });
    tog(bCols, 'on', lay._cols === 2);

    // Sync top-bar window tab pills in column order
    tabMap.forEach((el, id) => { if (!lay._wins.has(id)) el.remove(), tabMap.delete(id); });
    for (const f of getOrderedWindows(lay)) {
      let p = tabMap.get(f.winId);
      if (!p) {
        p = mk('div', 'tab'); (p as any)._id = f.winId;
        p.innerHTML = '<span></span><a class="pop" title="Pop out window">↗</a><a title="Close">×</a>';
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
    emPanel._el.hidden = !showEmpty;
    emClosedBox.hidden = true;
    if (showEmpty) { blurIme(); emPanel._upd(); }
  }
  syncLockUi();
};

const applyFanoutSwitch = (fRes: FanoutLayoutResult, updateHash = false) => {
  clearTimeout(awaitTm);
  const prevFid = getFocusedWinId(lay);
  if (fRes.activeWinId != null) {
    if (prevFid != null && prevFid !== fRes.activeWinId) { blurIme(prevFid); releaseAllKeys(prevFid); }
    focusWindow(lay, fRes.activeWinId, vp());
    const t = getTile(lay, fRes.activeWinId);
    if (t) draw(t);
  } else {
    blurIme(); releaseAllKeys();
    lay._focusedId = null;
  }
  if (updateHash) syncUrlHash();
  syncView();
  if (fRes.focusWinId != null) wc(fRes.focusWinId, 'focus', { focused: true });
  clearTimeout(vpTm); flushVp();
  if (fRes.activeWinId != null) focusIme();
  else if ((fanout.status === 'pick' || fanout.status === 'closed') && isOk() && hasLauncher() && !appReq) reqApps();
};
const pinAndFocus = (winId: number) => applyFanoutSwitch(fanoutPinWindow(fanout, winId, lay), true);
const switchToHub = () => {
  clearTimeout(awaitTm);
  fanoutSetWorkspace(fanout);
  syncUrlHash();
  const v = vp(), fid = getFocusedWinId(lay);
  if (fid != null) focusWindow(lay, fid, v);
  for (const t of getLatestLayout(lay)?.tiles ?? []) draw(t);
  syncView();
  clearTimeout(vpTm); flushVp();
  if (lay._wins.size) focusIme();
};

const resumeEvicted = () => {
  const id = getFanoutActiveWinId(fanout);
  if (id == null) return;
  (D.activeElement as HTMLElement | null)?.blur?.();
  wc(id, 'focus', { focused: true });
  lastVpKey = '';
  flushVp();
  focusIme();
};
on(evEl, 'pointerdown', (e: Event) => { e.stopPropagation(); });
on(evEl, 'pointerup', (e: Event) => { e.stopPropagation(); });
on(evEl, 'click', (e: Event) => { pd(e); e.stopPropagation(); resumeEvicted(); });

const focWin = (winId: number) => {
  if (!lay._wins.has(winId)) return;
  if (fanout.mode === 'window') {
    wc(winId, 'focus', { focused: true });
    if (fanout.evicted) { lastVpKey = ''; flushVp(); }
    focusIme();
    return;
  }
  const v = vp(), prevVis = visKey(v), prevFid = getFocusedWinId(lay);
  if (prevFid != null && prevFid !== winId) { blurIme(prevFid); releaseAllKeys(prevFid); }
  focusWindow(lay, winId, v);
  syncView();
  wc(winId, 'focus', { focused: true });
  if (visKey(v) !== prevVis) schedVp(50);
  focusIme();
};

const stepScroll = (dir: number): boolean | void => {
  if (fanout.mode === 'window') return false;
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

const stepFocus = (dir: number): boolean | void => {
  if (fanout.mode === 'window') return false;
  const ord = lay._order;
  if (ord.length < 2) return;
  const fid = getFocusedWinId(lay), cur = fid != null ? ord.indexOf(fid) : 0;
  const nextId = ord[Math.max(0, Math.min(ord.length - 1, cur + dir))];
  if (nextId !== fid) focWin(nextId);
};

const isInputBlocked = () => !au.hidden || !drEl.hidden || !swEl.hidden || !limEl.hidden || !emEl.hidden || isModalOpen();
initInput(send, lay, focWin, isInputBlocked, stepFocus, stepScroll, wsEl, imeEl, mb, syncLockUi);
if (nav.maxTouchPoints) mb.hidden = false;

// Top bar mousedown must not steal focus from #i; tab strip clicks focus/pop-out/close, wheel scrolls columns
on($('b'), 'mousedown', pd);
on(tabsEl, 'click', (e: MouseEvent) => {
  const t = e.target as HTMLElement, p = t.closest<HTMLElement>('.tab');
  if (!p) return;
  const id: number = (p as any)._id;
  if (t.classList.contains('pop')) e.stopPropagation(), popOutWin(id), focusIme();
  else if (t.tagName === 'A') e.stopPropagation(), wc(id, 'close'), focusIme();
  else focWin(id);
});
on(tabsEl, 'wheel', (e: WheelEvent) => {
  if (fanout.mode === 'window') return;
  pd(e);
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (d) stepScroll(d > 0 ? 1 : -1);
}, { passive: false });

// Drawer & switch modal backdrop click & Escape key to close
on(drEl, 'click', (e: MouseEvent) => { if (e.target === drEl) closeDrawer(); });
on(swEl, 'click', (e: MouseEvent) => { if (e.target === swEl) closeSwitch(); });
on(W, 'keydown', (e: KeyboardEvent) => {
  if (!drEl.hidden && e.key === 'Escape') pd(e), closeDrawer();
  else if (!swEl.hidden && e.key === 'Escape') pd(e), closeSwitch();
});

const onFrame = (sid: number, f: FrameSource, ptsUs: number) => {
  uploadFrame(sid, f);
  const aw = fanout.mode === 'window' ? getFanoutActiveWinId(fanout) : null;
  resolveLayoutForFrame(lay, sid, ptsUs)?.tiles.forEach((t) => {
    if (t.streamId === sid && (fanout.mode !== 'window' || t.winId === aw)) draw(t);
  });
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
  au.hidden = true; hideLimit(); sessionBeginConnect(sess); syncLockUi(); hud();

  const sock = ws = new WebSocket('ws' + L.origin.slice(4) + '/ws');
  sock.binaryType = 'arraybuffer';

  sock.onopen = () => {
    const v = vp();
    send(sessionOnOpen(sess, tok, {
      profiles: profs, maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      vw: v.w, vh: v.h, dpr: W.devicePixelRatio || 1,
      clientId: cid,
      mode: fanout.mode,
      pinWinId: getFanoutPinHint(fanout),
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
        if (hasLauncher() && (!lay._wins.size || fanout.mode === 'window')) reqApps();
        syncView();
        if (lay._wins.size) focusIme();
        schedVp(50);
      } else if (msg.t === 'layout') {
        if (msg.streams.length) {
          const prevP = sess._profile;
          sessionSyncCodec(sess, msg.streams[0].codec);
          if (sess._profile !== prevP) hud();
        }
        const v = vp(), prevN = lay._wins.size, prevVis = visKey(v), prevFid = activeWinId();
        const added = commitLayout(lay, msg, v);
        const fRes = fanoutOnLayout(fanout, lay, msg, added);
        if (fanout.mode === 'window') {
          if (fRes.activeWinId != null) focusWindow(lay, fRes.activeWinId, v);
          else lay._focusedId = null;
        }
        const nextFid = activeWinId();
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
        for (const t of msg.tiles) {
          if (fanout.mode !== 'window' || t.winId === fRes.activeWinId) draw(t);
        }
        if (fanout.mode === 'window') {
          if (fRes.focusWinId != null) wc(fRes.focusWinId, 'focus', { focused: true });
          if (fRes.claimWinId != null) {
            clearTimeout(awaitTm);
            if (!drEl.hidden && launchPend) closeDrawer();
            launchPend = false;
            if (fanout.launchTarget !== 'auto') {
              fanout.launchTarget = fRes.claimWinId;
              syncUrlHash();
            }
          }
          if ((fanout.status === 'pick' || fanout.status === 'closed') && isOk() && hasLauncher() && !appReq) reqApps();
        } else {
          if (added.length) {
            if (nextFid != null && !msg.tiles.find((t) => t.winId === nextFid)?.focused) wc(nextFid, 'focus', { focused: true });
            if (!drEl.hidden && launchPend) closeDrawer();
            launchPend = false;
          }
          if (!lay._wins.size && isOk() && hasLauncher() && (prevN > 0 || !appReq)) reqApps();
        }
        syncView();
        if (fanout.mode === 'window') {
          if (fRes.activeWinId != null && prevFid !== nextFid) focusIme();
          if (fRes.viewportChanged || fRes.claimWinId != null) { clearTimeout(vpTm); flushVp(); }
        } else {
          if (lay._wins.size && (!prevN || prevFid !== nextFid)) focusIme();
          if (visKey() !== prevVis || added.length || prevN !== lay._wins.size) schedVp(50);
        }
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
        if (!msg.ok) { launchPend = false; clearTimeout(awaitTm); fanoutMarkAwaitLaunch(fanout, false); }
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
    const prevFatal = sess._closeCode;
    const c = ev.code >= WS_CLOSE_AUTH_FAILED ? ev.code : (prevFatal >= WS_CLOSE_AUTH_FAILED ? prevFatal : ev.code);
    ws = null; clearTimeout(vpTm); vpTm = 0; clearTimeout(awaitTm); awaitTm = 0; lastVpKey = '';
    launching.forEach((id) => clearTimeout(id)); launching.clear();
    clrApps(); resetUi();
    blurIme(); releaseAllKeys(); dec?.closeAll();
    tx(trEl, ''); colsMap.clear(); tx(tabsEl, ''); tabMap.clear();
    resetLayout(lay); fanoutOnDisconnect(fanout); emEl.hidden = true; evEl.hidden = true; hideSwitch(); closeDrawer();
    sessionOnClose(sess, c, ev.reason); syncLockUi(); hud();
    if (c === WS_CLOSE_AUTH_FAILED) showAuth('Auth');
    else if (c === WS_CLOSE_MAX_CLIENTS) showLimit();
    else if (c < WS_CLOSE_AUTH_FAILED) setTimeout(() => !ws && connect(), 2000);
  };
};

const addB = (lb: string, fn: () => void, tip?: string) => {
  const b = btn(actEl, lb, () => { b.blur(); fn(); });
  if (tip) b.title = tip;
  return b;
};
const bSwitch = addB('Switch', () => (swEl.hidden ? openSwitch() : closeSwitch()), 'Switch window or Hub');
bSwitch.hidden = true;
const bLock = addB('Lock', () => {
  if (getLockedWinId() > 0) exitPointerLock();
  else { const fid = activeWinId(), cv = winCv(fid); if (fid != null && cv) requestWinPointerLock(cv, fid); }
});
bLock.hidden = true;
const bCols = addB('1|2', () => {
  setColumnMode(lay, lay._cols === 1 ? 2 : 1, vp());
  syncView();
  schedVp(50);
  focusIme();
}, 'Toggle 1 / 2 columns');
const bApp = addB('+', () => (drEl.hidden ? openDrawer() : closeDrawer()), 'Apps');
const bNewWin = addB('+Win', () => { popOutWin('auto'); focusIme(); }, 'Open independent auto-claim window');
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
    if (open && !swEl.hidden) hideSwitch();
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
const bKey = addB('Key', showAuth);
const bCloseWin = addB('×', () => {
  const id = getFanoutActiveWinId(fanout);
  if (id != null) wc(id, 'close'), focusIme();
}, 'Close window');
bCloseWin.hidden = true;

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
  const v = vp();
  if (fanout.mode !== 'window') {
    const eff = getEffectiveCols(lay, v), fid = getFocusedWinId(lay);
    if (eff !== prevEff && fid != null) scrollToWindow(lay, fid, v);
    else clampScroll(lay, v);
  }
  syncView();
  schedVp(200);
};
on(W, 'resize', onResize);
if (typeof ResizeObserver === 'function') new ResizeObserver(onResize).observe(wsEl);
on(W, 'hashchange', () => {
  const f = parseLaunchFragment(L.hash);
  if (f.token || /(?:^|[#&])token=/.test(L.hash)) {
    history.replaceState(null, '', L.pathname + L.search + f.cleanHash);
  }
  if (f.token) {
    tok = f.token;
    if (f.win != null) Object.assign(fanout, createFanoutState(f.win));
    else if (fanout.mode === 'window') fanoutSetWorkspace(fanout);
    syncView();
    connect();
    return;
  }
  if (f.win === 'auto') applyFanoutSwitch(fanoutSetAuto(fanout, lay));
  else if (typeof f.win === 'number') applyFanoutSwitch(fanoutPinWindow(fanout, f.win, lay));
  else if (fanout.mode === 'window') switchToHub();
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
  syncView();
  const wcProfs = !forceMse && W.isSecureContext ? await detectProfiles() : null;
  if (wcProfs) mode = 'WC', profs = wcProfs, dec = new WebCodecsDecoderPool(onFrame, onKey, onQ);
  else mode = 'MSE', profs = [BASELINE_PROFILE], dec = new MseDecoderPool(onFrame, onKey, onQ, removeStreamTex);
  hud(); connect();
})();
