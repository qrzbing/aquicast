// Aquicast v1.3 Web Client entry point: unified Hyprland-style multi-workspace (1..9),
// Niri horizontal scrolling columns per workspace, collaborative peer viewing,
// dynamic viewport sizing, Mode 3 offscreen culling, allowlisted app launcher, and transfer side-channels.

import {
  applyWinMeta, clampScroll, commitLayout, createLayoutState, focusWindow, getAllWindows,
  getEffectiveCols, getFocusedWinId, getLatestLayout, getOrderedWindows, getTile, getVisibleWinIds,
  recordFramePts, resetLayout, resolveLayoutForFrame, scrollColumns,
  scrollToWindow, setActiveWorkspace, setColumnMode,
} from './core/layout.ts';
import {
  BASELINE_PROFILE, decodeVideoPacket, DEFAULT_WORKSPACE, formatBytes, isValidWorkspace,
  MAX_WORKSPACE, MIN_WORKSPACE, parseLaunchFragment, parseServerMessage,
  WS_CLOSE_AUTH_FAILED, WS_CLOSE_MAX_CLIENTS,
  type AppListMsg, type ControlMessage, type LayoutTile,
} from './core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionHasFeature, sessionOnClose, sessionOnControl,
  sessionOnOpen, sessionRecordFrame, sessionReportQueue, sessionRequestKeyframe, sessionRoll,
  sessionSyncCodec, sessionTick,
} from './core/session.ts';
import {
  buildWsCleanHash, buildWsLaunchUrl, clearSessionToken, computeVisibleWorkspaceIds, countPeerViewers,
  countWindowsInWs, isTileEvicted, pickNextFreeWorkspace, readSessionToken,
  resolveClientIdWithBroadcast, writeSessionToken,
} from './core/workspace.ts';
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
const [st, ss, wsBarEl, tabsEl, actEl, wsEl, trEl, plEl, ntEl, emEl, mb, imeEl, drEl, swEl, mdEl, limEl, au, fm, at, ae] =
  's t wsbar tabs act w tr pl nt em m i dr sw md lim a f k e'.split(' ').map($) as any;

const sess = createSession(), lay = createLayoutState();
const colsMap = new Map<number, HTMLDivElement>();
const evMap = new Map<number, HTMLDivElement>();
const tabMap = new Map<number, HTMLDivElement>();

const initFrag = parseLaunchFragment(L.hash);
const forceMse = /(?:^|[?#&])mse=1(?:$|[&#])/.test(L.search + L.hash);
const hashMse = /(?:^|[#&])mse=1(?:$|[&#])/.test(L.hash);
let cid = '', requestedWs = typeof initFrag.ws === 'number' ? initFrag.ws : 0;
let myWs = requestedWs >= MIN_WORKSPACE ? requestedWs : DEFAULT_WORKSPACE;
lay._wsFilter = myWs;

let ws: WebSocket | null = null, tok = initFrag.token || readSessionToken() || '', profs: string[] = [], mode = '';
let dec: DecoderPool | null = null;
let vpTm: any = 0, ntTm: any = 0, evTm: any = 0, lastVpKey = '', lastWsBarKey = '', prevEff = 1, lastWheelAt = 0;
const lastSentVis = new Set<number>(), evictedSet = new Set<number>();
let appList: AppListMsg | null = null, appReq = false, launchPend = false;
let launchMsg = '', launchOk: boolean | null = null;
let moveWinId: number | null = null, pendingFocusWinId = 0;
const launching = new Map<string, any>();

if (initFrag.token) writeSessionToken(initFrag.token);
if (initFrag.token || /(?:^|[#&])(token|win)=/.test(L.hash)) {
  history.replaceState(null, '', L.pathname + L.search + initFrag.cleanHash);
}

const vp = () => ({ w: wsEl.clientWidth, h: wsEl.clientHeight });
const send = (m?: ControlMessage | null) => { if (m && ws?.readyState === 1) ws.send(JSON.stringify(m)); };
const wc = (winId: number, op: 'focus' | 'close' | 'move_ws', x?: object) =>
  send({ t: 'win_ctrl', winId, op, ...x } as ControlMessage);
const isOk = () => sess._state === 'connected';
const hasVp = () =>
  sessionHasFeature(sess, 'viewport') || sessionHasFeature(sess, 'active-set') ||
  sessionHasFeature(sess, 'fanout') || sessionHasFeature(sess, 'workspaces');
const hasLauncher = () => sessionHasFeature(sess, 'launcher') || appList != null;
const tileWs = (t: Pick<LayoutTile, 'ws'>) => (isValidWorkspace(t.ws) ? t.ws : DEFAULT_WORKSPACE);
const draw = (t: LayoutTile, r = colsMap.get(t.winId)) =>
  r && t.streamId > 0 && t.w > 0 && t.h > 0 && renderTile(t.streamId, t, r.firstChild as HTMLCanvasElement);

const syncUrlHash = () => {
  const h = buildWsCleanHash(myWs, hashMse);
  if (L.hash !== h) history.replaceState(null, '', L.pathname + L.search + h);
};

const hud = () => {
  const s = sess._state, ok = isOk();
  sessionRoll(sess, now());
  st.style.color = ok ? '#2c5' : s === 'error' ? '#f55' : '#fa0';
  tx(st, ok ? (sess._emitter || 'OK') : sess._err || s);
  const info = ok ? `${mode} ${sess._fps}fps ${sess._lat / 1e3 | 0}ms ${sess._rtt}ms ${sess._profile}` : mode;
  tx(ss, info);
  st.title = ok ? `${sess._emitter || 'OK'} · ${info}` : (sess._err || s);
};

// Dynamic viewport reporting (always includes visible[] including [] on empty WS + ws: myWs)
const flushVp = () => {
  vpTm = 0;
  if (!isOk() || !hasVp() || !getLatestLayout(lay)) return;
  const v = vp();
  if (v.w < 1 || v.h < 1) return;
  const dpr = W.devicePixelRatio || 1;
  const cols: 1 | 2 = getEffectiveCols(lay, v);
  const visible = getVisibleWinIds(lay, v);
  const key = `${myWs},${v.w},${v.h},${dpr},${cols},${visible.join('.')}`;
  if (key === lastVpKey) return;
  lastVpKey = key;
  lastSentVis.clear();
  for (const id of visible) lastSentVis.add(id);
  send({ t: 'viewport', w: v.w, h: v.h, dpr, cols, visible, mode: 'workspace', ws: myWs });
  clearTimeout(evTm); evTm = 0;
  if (visible.some((id) => isTileEvicted(getTile(lay, id)))) {
    const delay = lay._wins.size > 4 && (getLatestLayout(lay)?.streams.length ?? 0) > 0 ? 250 : 1500;
    evTm = setTimeout(() => {
      evTm = 0;
      let ch = false;
      for (const id of lastSentVis) {
        if (isTileEvicted(getTile(lay, id)) && !evictedSet.has(id)) evictedSet.add(id), ch = true;
      }
      if (ch) syncLockUi();
    }, delay);
  }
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

const openWsPopup = (targetWs: 'auto' | number): boolean => {
  const url = buildWsLaunchUrl(L.origin, L.pathname, tok, targetWs, forceMse);
  const w = W.open(url, '_blank', 'popup,width=1280,height=800');
  if (!w) notify('Popup blocked — allow popups or copy New-WS URL', 'er', 3500);
  return !!w;
};

const copyNewWsUrl = async () => {
  const url = buildWsLaunchUrl(L.origin, L.pathname, tok, 'auto', forceMse);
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
  if (copied) notify('Copied New-WS URL', 'ok');
  else { try { prompt('Copy New-WS URL:', url); } catch {} notify('Copy URL from prompt', '', 3000); }
  focusIme();
};

const moveWinToWs = (winId: number, targetWs: number) => {
  if (!isValidWorkspace(targetWs) || !lay._wins.has(winId)) return;
  if (lay._wins.get(winId)!.ws === targetWs) return;
  if (targetWs === myWs) pendingFocusWinId = winId;
  if (getFocusedWinId(lay) === winId) {
    exitPointerLock();
    blurIme(winId);
    releaseAllKeys(winId);
  }
  wc(winId, 'move_ws', { ws: targetWs });
  notify(`Moved to WS ${targetWs}`, 'ok', 1500);
};

const tearOffWin = (winId: number) => {
  if (!lay._wins.has(winId)) return;
  const targetWs = pickNextFreeWorkspace(myWs, lay._wins.values(), lay._wsViewers);
  if (!openWsPopup(targetWs)) return;
  moveWinToWs(winId, targetWs);
};

// Shared launcher panel for empty workspace (#em) and '+' drawer overlay (#dr)
const reqApps = () => {
  if (!isOk() || !hasLauncher()) return;
  appReq = true;
  send({ t: 'app_list_req' });
  syncLaunchers();
};

const createLauncherPanel = (root: HTMLElement, isDrawer: boolean) => {
  const pnl = mk('div', 'pnl'), row = mk('div', 'row');
  const titleEl = mk('b', '', isDrawer ? `Launch App (WS ${myWs})` : `Workspace ${myWs}`);
  row.append(titleEl);
  const bRef = btn(row, 'Refresh', () => { launchMsg = ''; launchOk = null; reqApps(); });
  if (isDrawer) btn(row, '×', () => closeDrawer());

  const actRow = isDrawer ? mk('div', 'row') : null;
  if (actRow) {
    btn(actRow, '+WS', () => { closeDrawer(); openWsPopup('auto'); });
    btn(actRow, 'Copy New-WS URL', () => { void copyNewWsUrl(); });
  }

  const inp = mk('input', 'inp'); inp.type = 'search'; inp.placeholder = 'Filter apps…';
  const msgEl = mk('p', 'msg'), listEl = mk('div', 'list'), stEl = mk('div', 'st');

  const moveLbl = !isDrawer ? mk('div', 'sub', 'Move window here') : null;
  const moveSec = !isDrawer ? mk('div', 'list') : null;
  if (moveSec) moveSec.style.maxHeight = '150px';

  pnl.append(row);
  if (actRow) pnl.append(actRow);
  pnl.append(inp, msgEl, listEl, stEl);
  if (moveLbl && moveSec) pnl.append(moveLbl, moveSec);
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
        send({ t: 'app_launch', instId: a.instId, appKey: a.appKey, ws: myWs });
        syncLaunchers();
      };
      listEl.append(b);
    }
  };
  on(inp, 'input', renderList);

  const update = () => {
    const ok = isOk(), feat = hasLauncher();
    const hasApps = ok && feat && appList?.enabled === true && (appList.apps.length > 0);
    tx(titleEl, isDrawer ? `Launch App (WS ${myWs})` : `Workspace ${myWs}`);

    bRef.hidden = !(ok && feat);
    inp.hidden = listEl.hidden = !hasApps;
    msgEl.hidden = hasApps;

    if (!ok) tx(msgEl, 'Not connected.');
    else if (!feat || (appList && !appList.enabled)) {
      tx(msgEl, (isDrawer ? 'LAN Remote Launch is disabled — enable it' : `Workspace ${myWs} is empty — open an app or enable LAN Remote Launch`) + ' in Oronix Settings → Aquicast.');
    } else if (!appList) tx(msgEl, 'Loading apps…');
    else if (!appList.apps.length) {
      tx(msgEl, 'No launchable apps found — start a Linux instance or open an app on Oronix.');
    } else renderList();

    tx(stEl, launchMsg || (appList && !appList.enabled && appList.reason ? appList.reason : ''));
    tog(stEl, 'ok', launchOk === true);
    tog(stEl, 'er', launchOk === false);

    if (moveLbl && moveSec) {
      const others = getAllWindows(lay).filter((w) => w.ws !== myWs);
      moveLbl.hidden = moveSec.hidden = !others.length;
      if (others.length) {
        tx(moveSec, '');
        for (const f of others) {
          const b = mk('button', 'app');
          b.append(mk('span', '', `[WS ${f.ws}] ${f.title || f.appId || '#' + f.winId}`), mk('span', 'tag', 'Move'));
          b.onclick = () => moveWinToWs(f.winId, myWs);
          moveSec.append(b);
        }
      }
    }
  };

  return { _el: pnl, _upd: update, _foc: () => { if (!inp.hidden) inp.focus(); }, _clr: () => { inp.value = ''; } };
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
  const blk = isInputBlocked();
  plEl.hidden = !(want && !isLocked && !isPointerLockDenied(fid!) && !blk);
  const visSet = new Set(getVisibleWinIds(lay, vp()));
  evMap.forEach((ev, id) => {
    ev.hidden = !(isOk() && !blk && visSet.has(id) && evictedSet.has(id) && isTileEvicted(getTile(lay, id)));
  });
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

const hideSwitch = () => { swEl.hidden = true; moveWinId = null; };
const closeSwitch = () => { hideSwitch(); syncLockUi(); if (getFocusedWinId(lay) != null) focusIme(); };
const renderMoveWs = () => {
  if (moveWinId == null || !lay._wins.has(moveWinId)) { hideSwitch(); return; }
  const id = moveWinId, wf = lay._wins.get(id)!;
  tx(swEl, '');
  const pnl = mk('div', 'pnl'), row = mk('div', 'row'), grid = mk('div', 'wsg'), acts = mk('div', 'row');
  row.append(mk('b', '', `Move "${wf.title || wf.appId || '#' + id}" to Workspace`));
  btn(row, '×', closeSwitch);
  for (let k = MIN_WORKSPACE; k <= MAX_WORKSPACE; k++) {
    const cnt = countWindowsInWs(k, lay._wins.values());
    const peers = countPeerViewers(k, myWs, lay._wsViewers);
    const isCur = k === wf.ws;
    const b = mk('button');
    b.type = 'button';
    b.disabled = isCur;
    tog(b, 'cur', isCur);
    tog(b, 'peer', peers > 0);
    b.title = `Workspace ${k} · ${cnt} window(s)` + (peers > 0 ? ' · open in another window' : '');
    b.append(mk('span', '', `WS ${k}`));
    if (isCur) b.append(mk('span', 'tag cur', `${cnt}`));
    else if (cnt > 0) b.append(mk('span', 'tag', `${cnt}`));
    b.onclick = () => { hideSwitch(); moveWinToWs(id, k); syncLockUi(); focusIme(); };
    grid.append(b);
  }
  btn(acts, 'Pop out to new WS ↗', () => { hideSwitch(); tearOffWin(id); syncLockUi(); focusIme(); });
  pnl.append(row, grid, acts);
  swEl.append(pnl);
};
const openMoveWs = (winId: number) => {
  if (!lay._wins.has(winId)) return;
  closeModal(false); hideDrawer();
  moveWinId = winId;
  swEl.hidden = false;
  pauseInput(); syncLockUi();
  renderMoveWs();
};

const hideDrawer = () => { drEl.hidden = true; tog(bApp, 'on', false); launchPend = false; drPanel._clr(); };
const closeDrawer = () => { hideDrawer(); syncLockUi(); if (getFocusedWinId(lay) != null) focusIme(); };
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

const resumeEvicted = (winId: number) => {
  if (!lay._wins.has(winId)) return;
  (D.activeElement as HTMLElement | null)?.blur?.();
  evictedSet.delete(winId);
  focusWindow(lay, winId, vp());
  syncView();
  wc(winId, 'focus', { focused: true });
  lastVpKey = '';
  clearTimeout(vpTm);
  flushVp();
  focusIme();
};

const syncColumnsDom = () => {
  const ord = getOrderedWindows(lay);
  const activeSet = new Set(ord.map((f) => f.winId));
  colsMap.forEach((r, id) => {
    if (!activeSet.has(id)) {
      if (r.classList.contains('drop')) clearDropState(false);
      r.remove();
      colsMap.delete(id);
      evMap.delete(id);
    }
  });
  for (let i = 0; i < ord.length; i++) {
    const id = ord[i].winId;
    let r = colsMap.get(id);
    if (!r) {
      r = mk('div', 'c'); (r as any)._id = id;
      const cv = mk('canvas');
      const ev = mk('div', 'ev');
      ev.hidden = true;
      const b = mk('button', '', 'Slot limit (4/4) · Click to resume');
      b.type = 'button';
      ev.append(b);
      on(ev, 'pointerdown', (e: Event) => { e.stopPropagation(); });
      on(ev, 'pointerup', (e: Event) => { e.stopPropagation(); });
      on(ev, 'click', (e: Event) => { pd(e); e.stopPropagation(); resumeEvicted(id); });
      r.append(cv, ev);
      colsMap.set(id, r);
      evMap.set(id, ev);
    }
    if (trEl.children[i] !== r) trEl.insertBefore(r, trEl.children[i] ?? null);
  }
};

const syncWsBar = () => {
  const wsIds = computeVisibleWorkspaceIds(myWs, lay._wins.values(), lay._wsViewers);
  const sig = wsIds.map((k) =>
    `${k}:${k === myWs ? 1 : 0}:${countWindowsInWs(k, lay._wins.values())}:${countPeerViewers(k, myWs, lay._wsViewers) > 0 ? 1 : 0}`,
  ).join('|');
  if (sig === lastWsBarKey) return;
  lastWsBarKey = sig;
  tx(wsBarEl, '');
  for (const k of wsIds) {
    const cnt = countWindowsInWs(k, lay._wins.values());
    const peers = countPeerViewers(k, myWs, lay._wsViewers);
    const b = mk('button', 'ws', '' + k);
    b.type = 'button';
    tog(b, 'cur', k === myWs);
    tog(b, 'occ', cnt > 0);
    tog(b, 'peer', peers > 0);
    b.title = `Workspace ${k} · ${cnt} window(s)` + (peers > 0 ? ' · open in another window' : '');
    b.onclick = () => { b.blur(); switchWorkspace(k); };
    wsBarEl.append(b);
  }
  const bAdd = mk('button', 'ws add', '+WS');
  bAdd.type = 'button';
  bAdd.title = 'Open new workspace window';
  bAdd.onclick = () => { bAdd.blur(); openWsPopup('auto'); focusIme(); };
  wsBarEl.append(bAdd);
};

const syncView = () => {
  const v = vp(), eff = getEffectiveCols(lay, v);
  prevEff = eff;
  clampScroll(lay, v);
  syncWsBar();

  const ord = getOrderedWindows(lay);
  const fid = getFocusedWinId(lay);
  const ff = fid != null ? lay._wins.get(fid) : undefined;
  D.title = ff ? `[WS ${myWs}] ${ff.title || ff.appId || '#' + fid} · Aquicast` : `[WS ${myWs}] Aquicast`;

  const visSet = new Set(getVisibleWinIds(lay, v));
  tog(trEl, 'c2', eff === 2);
  trEl.style.transform = `translateX(-${lay._scrollIdx * (100 / eff)}%)`;
  colsMap.forEach((el, id) => { tog(el, 'f', id === fid); });
  tog(bCols, 'on', lay._cols === 2);

  // Sync top-bar window tab pills strictly for windows in myWs
  const activeSet = new Set(ord.map((f) => f.winId));
  tabMap.forEach((el, id) => { if (!activeSet.has(id)) el.remove(), tabMap.delete(id); });
  for (let i = 0; i < ord.length; i++) {
    const f = ord[i];
    let p = tabMap.get(f.winId);
    if (!p) {
      p = mk('div', 'tab'); (p as any)._id = f.winId;
      p.innerHTML = '<span></span><a class="mv" title="Move to workspace">→</a><a class="pop" title="Pop out to new workspace">↗</a><a class="cls" title="Close">×</a>';
      tabMap.set(f.winId, p);
    }
    if (tabsEl.children[i] !== p) tabsEl.insertBefore(p, tabsEl.children[i] ?? null);
    tx(p.firstChild!, f.title || f.appId || '#' + f.winId);
    tog(p, 'f', f.winId === fid);
    tog(p, 'v', f.winId !== fid && visSet.has(f.winId));
  }
  if (fid != null) { try { tabMap.get(fid)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {} }

  // Empty workspace state (#em)
  const showEmpty = isOk() && !ord.length;
  emEl.hidden = !showEmpty;
  if (showEmpty) { blurIme(); emPanel._upd(); }
  if (!drEl.hidden) drPanel._upd();
  if (!swEl.hidden) renderMoveWs();
  syncLockUi();
};

const switchWorkspace = (targetWs: number, updateHash = true) => {
  if (!isValidWorkspace(targetWs) || targetWs === myWs) return;
  const prevFid = getFocusedWinId(lay);
  exitPointerLock();
  blurIme(prevFid);
  releaseAllKeys(prevFid);
  hideSwitch();
  pendingFocusWinId = 0;
  evictedSet.clear();
  clearTimeout(evTm); evTm = 0;
  myWs = targetWs;
  requestedWs = targetWs;
  setActiveWorkspace(lay, targetWs, vp());
  if (updateHash) syncUrlHash();
  syncColumnsDom();
  const latest = getLatestLayout(lay);
  if (latest) {
    for (const t of latest.tiles) {
      if (tileWs(t) === myWs) draw(t);
    }
  }
  syncView();
  const nextFid = getFocusedWinId(lay);
  if (nextFid != null) wc(nextFid, 'focus', { focused: true });
  else if (prevFid != null) wc(prevFid, 'focus', { focused: false });
  clearTimeout(vpTm);
  flushVp();
  if (nextFid != null) focusIme();
  else if (isOk() && hasLauncher() && !appReq) reqApps();
};

const focWin = (winId: number) => {
  if (!lay._wins.has(winId) || lay._wins.get(winId)!.ws !== myWs) return;
  const v = vp(), prevVis = visKey(v), prevFid = getFocusedWinId(lay);
  if (prevFid != null && prevFid !== winId) { blurIme(prevFid); releaseAllKeys(prevFid); }
  focusWindow(lay, winId, v);
  syncView();
  wc(winId, 'focus', { focused: true });
  if (visKey(v) !== prevVis) schedVp(50);
  focusIme();
};

const stepScroll = (dir: number): boolean | void => {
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
  const ord = getOrderedWindows(lay).map((f) => f.winId);
  if (ord.length < 2) return;
  const fid = getFocusedWinId(lay), cur = fid != null ? ord.indexOf(fid) : 0;
  const nextId = ord[Math.max(0, Math.min(ord.length - 1, cur + dir))];
  if (nextId !== fid) focWin(nextId);
};

const isInputBlocked = () => !au.hidden || !drEl.hidden || !swEl.hidden || !limEl.hidden || !emEl.hidden || isModalOpen();
initInput(
  send, lay, focWin, isInputBlocked, stepFocus, stepScroll, wsEl, imeEl, mb, syncLockUi,
  (targetWs) => switchWorkspace(targetWs),
  (targetWs) => { const fid = getFocusedWinId(lay); if (fid != null) moveWinToWs(fid, targetWs); },
);
if (nav.maxTouchPoints) mb.hidden = false;

// Top bar mousedown must not steal focus from #i; tab strip clicks focus/move/pop-out/close, wheel scrolls columns
on($('b'), 'mousedown', pd);
on(tabsEl, 'click', (e: MouseEvent) => {
  const t = e.target as HTMLElement, p = t.closest<HTMLElement>('.tab');
  if (!p) return;
  const id: number = (p as any)._id;
  if (t.classList.contains('mv')) e.stopPropagation(), openMoveWs(id);
  else if (t.classList.contains('pop')) e.stopPropagation(), tearOffWin(id), focusIme();
  else if (t.classList.contains('cls') || t.tagName === 'A') e.stopPropagation(), wc(id, 'close'), focusIme();
  else focWin(id);
});
on(tabsEl, 'contextmenu', (e: MouseEvent) => {
  const p = (e.target as HTMLElement).closest<HTMLElement>('.tab');
  if (!p) return;
  pd(e);
  openMoveWs((p as any)._id);
});
on(tabsEl, 'wheel', (e: WheelEvent) => {
  pd(e);
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (d) stepScroll(d > 0 ? 1 : -1);
}, { passive: false });

// Drawer & move-WS modal backdrop click, Escape key, and empty-WS Alt+Shift+1..9 switching
on(drEl, 'click', (e: MouseEvent) => { if (e.target === drEl) closeDrawer(); });
on(swEl, 'click', (e: MouseEvent) => { if (e.target === swEl) closeSwitch(); });
on(W, 'keydown', (e: KeyboardEvent) => {
  if (e.defaultPrevented) return;
  if (!drEl.hidden && e.key === 'Escape') pd(e), closeDrawer();
  else if (!swEl.hidden && e.key === 'Escape') pd(e), closeSwitch();
  else if (!emEl.hidden && au.hidden && drEl.hidden && swEl.hidden && limEl.hidden && !isModalOpen()) {
    const dm = /^Digit([1-9])$/.exec(e.code);
    if (dm && e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      pd(e);
      if (!e.repeat) switchWorkspace(+dm[1]);
    }
  }
});

const onFrame = (sid: number, f: FrameSource, ptsUs: number) => {
  uploadFrame(sid, f);
  resolveLayoutForFrame(lay, sid, ptsUs)?.tiles.forEach((t) => {
    if (t.streamId === sid && colsMap.has(t.winId)) draw(t);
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
      mode: 'workspace',
      ws: requestedWs,
    }, now()));
  };
  sock.onmessage = (ev) => {
    const t0 = now();
    if (typeof ev.data === 'string') {
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      send(sessionOnControl(sess, msg, t0).reply);
      if (msg.t === 'error' && msg.code === WS_CLOSE_AUTH_FAILED) clearSessionToken();
      if (msg.t === 'server_hello' && isOk()) {
        clrApps(); lastVpKey = ''; lastSentVis.clear(); evictedSet.clear(); pendingFocusWinId = 0; clearTimeout(evTm); evTm = 0;
        const assignedWs = sess._ws || (requestedWs >= MIN_WORKSPACE ? requestedWs : DEFAULT_WORKSPACE);
        myWs = assignedWs;
        requestedWs = assignedWs;
        if (lay._wsFilter !== myWs) setActiveWorkspace(lay, myWs, vp());
        syncUrlHash();
        syncColumnsDom();
        if (hasLauncher() && !getOrderedWindows(lay).length) reqApps();
        syncView();
        if (lay._wins.size) focusIme();
      } else if (msg.t === 'layout') {
        if (msg.streams.length) {
          const prevP = sess._profile;
          sessionSyncCodec(sess, msg.streams[0].codec);
          if (sess._profile !== prevP) hud();
        }
        const v = vp(), prevN = getOrderedWindows(lay).length, prevVis = visKey(v), prevFid = getFocusedWinId(lay);
        const prevStreamed = new Set<number>();
        for (const id of getVisibleWinIds(lay, v)) {
          if (!isTileEvicted(getTile(lay, id))) prevStreamed.add(id);
        }
        const added = commitLayout(lay, msg, v);
        let focusNowId: number | null = null;
        if (pendingFocusWinId > 0) {
          const pf = lay._wins.get(pendingFocusWinId);
          if (!pf) pendingFocusWinId = 0;
          else if (pf.ws === myWs) {
            focusNowId = pendingFocusWinId;
            pendingFocusWinId = 0;
            focusWindow(lay, focusNowId, v);
          }
        }
        const nextFid = getFocusedWinId(lay);
        if (prevFid != null && prevFid !== nextFid) { blurIme(prevFid); releaseAllKeys(prevFid); }
        dec!.sync(msg.streams);
        syncColumnsDom();
        const curVisIds = getVisibleWinIds(lay, v);
        const curVisSet = new Set(curVisIds);
        let newlyCulled = false;
        evictedSet.clear();
        for (const t of msg.tiles) {
          if (tileWs(t) === myWs) {
            draw(t);
            if (curVisSet.has(t.winId) && isTileEvicted(t)) {
              if (lastSentVis.has(t.winId) && lay._wins.size > 4 && msg.streams.length > 0) evictedSet.add(t.winId);
              if (prevStreamed.has(t.winId)) newlyCulled = true;
            }
          }
        }
        const hasCulledVis = curVisIds.some((id) => isTileEvicted(getTile(lay, id)));
        if (!hasCulledVis) { clearTimeout(evTm); evTm = 0; }
        const curN = getOrderedWindows(lay).length;
        const addedHere = added.filter((id) => (lay._wins.get(id)?.ws ?? DEFAULT_WORKSPACE) === myWs);
        if (focusNowId != null) {
          wc(focusNowId, 'focus', { focused: true });
        } else if (addedHere.length) {
          if (nextFid != null && !msg.tiles.find((t) => t.winId === nextFid)?.focused) wc(nextFid, 'focus', { focused: true });
          if (!drEl.hidden && launchPend) closeDrawer();
          launchPend = false;
        }
        if (!curN && isOk() && hasLauncher() && (prevN > 0 || !appReq)) reqApps();
        syncView();
        if (curN && (!prevN || prevFid !== nextFid)) focusIme();
        const curVis = visKey(v);
        if (!lastVpKey || focusNowId != null || (prevN === 0 && curN > 0) || newlyCulled || (hasCulledVis && curVis !== prevVis)) {
          clearTimeout(vpTm);
          flushVp();
        } else if (curVis !== prevVis || addedHere.length || prevN !== curN) {
          schedVp(50);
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
    const prevFatal = sess._closeCode;
    const c = ev.code >= WS_CLOSE_AUTH_FAILED ? ev.code : (prevFatal >= WS_CLOSE_AUTH_FAILED ? prevFatal : ev.code);
    ws = null; clearTimeout(vpTm); vpTm = 0; clearTimeout(evTm); evTm = 0; lastVpKey = ''; lastWsBarKey = '';
    lastSentVis.clear(); evictedSet.clear(); pendingFocusWinId = 0;
    launching.forEach((id) => clearTimeout(id)); launching.clear();
    clrApps(); resetUi();
    blurIme(); releaseAllKeys(); dec?.closeAll();
    tx(trEl, ''); colsMap.clear(); evMap.clear(); tx(tabsEl, ''); tabMap.clear();
    resetLayout(lay); emEl.hidden = true; hideSwitch(); closeDrawer();
    sessionOnClose(sess, c, ev.reason); syncView(); hud();
    if (c === WS_CLOSE_AUTH_FAILED) { clearSessionToken(); tok = ''; showAuth('Auth'); }
    else if (c === WS_CLOSE_MAX_CLIENTS) showLimit();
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
  const f = parseLaunchFragment(L.hash);
  if (f.token || /(?:^|[#&])(token|win)=/.test(L.hash)) {
    history.replaceState(null, '', L.pathname + L.search + f.cleanHash);
  }
  if (f.token) {
    tok = f.token;
    writeSessionToken(tok);
    if (typeof f.ws === 'number') {
      requestedWs = f.ws;
      myWs = f.ws;
      setActiveWorkspace(lay, f.ws, vp());
      syncColumnsDom();
    } else if (f.ws === 'auto') {
      requestedWs = 0;
    }
    syncView();
    connect();
    return;
  }
  if (typeof f.ws === 'number') switchWorkspace(f.ws, false);
});
on(fm, 'submit', (e: Event) => { pd(e); tok = at.value.trim(); at.value = ''; if (tok) writeSessionToken(tok); connect(); });

setInterval(() => {
  const t = sessionTick(sess, now());
  send(t.sendPing);
  if (t.timedOut) ws?.close();
  if (isOk()) dec?.checkStalls();
  hud();
}, 250);

(async () => {
  syncView();
  const [cidRes, wcProfs] = await Promise.all([
    resolveClientIdWithBroadcast(undefined, W),
    !forceMse && W.isSecureContext ? detectProfiles() : Promise.resolve(null),
  ]);
  cid = cidRes.cid;
  on(W, 'pagehide', () => cidRes.close());
  if (cidRes.wasDuplicate) {
    requestedWs = 0;
    myWs = DEFAULT_WORKSPACE;
    lay._wsFilter = myWs;
    const clean = buildWsCleanHash(null, hashMse);
    if (L.hash !== clean) history.replaceState(null, '', L.pathname + L.search + clean);
    lastWsBarKey = '';
    syncView();
  }
  if (wcProfs) mode = 'WC', profs = wcProfs, dec = new WebCodecsDecoderPool(onFrame, onKey, onQ);
  else mode = 'MSE', profs = [BASELINE_PROFILE], dec = new MseDecoderPool(onFrame, onKey, onQ, removeStreamTex);
  hud(); connect();
})();
