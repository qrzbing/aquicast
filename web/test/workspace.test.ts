import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  clampScroll, commitLayout, createLayoutState, focusWindow, getAllWindows, getEffectiveCols,
  getFocusedWinId, getOrderedWindows, getVisibleWinIds, resetLayout, scrollColumns,
  setActiveWorkspace, setColumnMode,
} from '../core/layout.ts';
import {
  DEFAULT_WORKSPACE, DEFAULT_WS_PILLS, isValidClientId, isValidWorkspace, MAX_WORKSPACE,
  MIN_WORKSPACE, parseControlMessage, parseLaunchFragment, parseServerMessage,
  parseTokenFragment, validateControlMessage, WS_CLOSE_MAX_CLIENTS,
  type LayoutMsg, type LayoutTile,
} from '../core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionHasFeature, sessionOnClose,
  sessionOnControl, sessionOnOpen, sessionSyncCodec,
} from '../core/session.ts';
import {
  buildWsCleanHash, buildWsLaunchUrl, CID_CHANNEL_NAME, clearSessionToken, CLIENT_ID_STORAGE_KEY,
  computeVisibleWorkspaceIds, countPeerViewers, countWindowsInWs, DEFAULT_CID_PROBE_TIMEOUT_MS,
  getOrCreateClientId, isTileEvicted, pickNextFreeWorkspace, readSessionToken,
  resolveClientIdWithBroadcast, SESSION_TOKEN_STORAGE_KEY, WIN_CID_PREFIX, writeSessionToken,
  type BroadcastChannelLike, type NameCarrier, type SimpleStorage,
} from '../core/workspace.ts';
import { MseDecoderPool } from '../platform/decoder_mse.ts';

const VP = { w: 1280, h: 800 };

const makeTile = (winId: number, overrides: Partial<LayoutTile> = {}): LayoutTile => {
  const streamId = overrides.streamId ?? 1;
  return {
    winId,
    streamId,
    x: 0,
    y: 0,
    w: streamId > 0 ? 1248 : 0,
    h: streamId > 0 ? 1440 : 0,
    lw: 1248,
    lh: 1440,
    scale: 1,
    title: `win-${winId}`,
    appId: `app-${winId}`,
    parentWinId: 0,
    focused: false,
    imeActive: false,
    ...overrides,
  };
};

const makeLayout = (
  epoch: number,
  tiles: LayoutTile[],
  wsViewers?: number[],
  hasStream = true,
): LayoutMsg => ({
  t: 'layout',
  epoch,
  gutter: 64,
  streams: hasStream && tiles.some((t) => t.streamId > 0)
    ? [{ id: 1, codec: 'avc1.640033', w: 2560, h: 1440, fps: 60 }]
    : [],
  tiles,
  ...(wsViewers !== undefined ? { wsViewers } : {}),
});

const makeMockStorage = (
  initial: Record<string, string> = {},
  withRemove = true,
): SimpleStorage & { data: Map<string, string> } => {
  const data = new Map(Object.entries(initial));
  const st: SimpleStorage & { data: Map<string, string> } = {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
  };
  if (withRemove) st.removeItem = (k) => { data.delete(k); };
  return st;
};

function makeBroadcastHub() {
  const channels = new Map<string, Set<MockCh>>();
  class MockCh implements BroadcastChannelLike {
    name: string;
    onmessage: ((ev: { data: any }) => void) | null = null;
    closed = false;
    constructor(name: string) {
      this.name = name;
      let set = channels.get(name);
      if (!set) channels.set(name, (set = new Set()));
      set.add(this);
    }
    postMessage(msg: any) {
      if (this.closed) return;
      const peers = [...(channels.get(this.name) ?? [])];
      queueMicrotask(() => {
        for (const p of peers) {
          if (p !== this && !p.closed && p.onmessage) p.onmessage({ data: structuredClone(msg) });
        }
      });
    }
    close() {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }
  return {
    createChannel: (name: string): BroadcastChannelLike => new MockCh(name),
    activeCount: (name = CID_CHANNEL_NAME) => channels.get(name)?.size ?? 0,
  };
}

// ---------------------------------------------------------------------------
// 1. Protocol v1.3 Constants, URL Fragment Parsing & Control Message Validation
// ---------------------------------------------------------------------------

test('proto v1.3: workspace constants, isValidWorkspace, parseLaunchFragment, and WS URL helpers', () => {
  assert.equal(MIN_WORKSPACE, 1);
  assert.equal(MAX_WORKSPACE, 9);
  assert.equal(DEFAULT_WORKSPACE, 1);
  assert.equal(DEFAULT_WS_PILLS, 4);

  for (let k = 1; k <= 9; k++) assert.equal(isValidWorkspace(k), true);
  for (const bad of [0, -1, 10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined, {}]) {
    assert.equal(isValidWorkspace(bad), false);
  }

  const tok = '0123456789abcdef0123456789abcdef';

  assert.deepEqual(parseLaunchFragment(`#token=${tok}`), {
    token: tok, ws: null, win: null, cleanHash: '',
  });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&ws=auto`), {
    token: tok, ws: 'auto', win: null, cleanHash: '#ws=auto',
  });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&ws=3`), {
    token: tok, ws: 3, win: null, cleanHash: '#ws=3',
  });
  // Reversed order + case-insensitive auto + mse=1 preservation
  assert.deepEqual(parseLaunchFragment(`#ws=9&mse=1&token=${tok}`), {
    token: tok, ws: 9, win: null, cleanHash: '#ws=9&mse=1',
  });
  assert.deepEqual(parseLaunchFragment(`#ws=AUTO&token=${tok}&mse=1`), {
    token: tok, ws: 'auto', win: null, cleanHash: '#ws=auto&mse=1',
  });
  // Reload without token keeps #ws=
  assert.deepEqual(parseLaunchFragment('#ws=4'), {
    token: null, ws: 4, win: null, cleanHash: '#ws=4',
  });
  assert.deepEqual(parseLaunchFragment('#mse=1&token=' + tok), {
    token: tok, ws: null, win: null, cleanHash: '#mse=1',
  });
  // Legacy #win=... is parsed for backward compatibility AND stripped from cleanHash
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=3`), {
    token: tok, ws: null, win: 3, cleanHash: '',
  });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=auto&ws=5&mse=1`), {
    token: tok, ws: 5, win: 'auto', cleanHash: '#ws=5&mse=1',
  });
  // Invalid ws values sanitized
  for (const badWs of ['0', '10', '-2', '01', 'abc', '1.5']) {
    assert.deepEqual(parseLaunchFragment(`#token=${tok}&ws=${badWs}`), {
      token: tok, ws: null, win: null, cleanHash: '',
    }, `bad ws=${badWs}`);
  }
  assert.deepEqual(parseLaunchFragment(''), { token: null, ws: null, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment('#token=bad%20tok&ws=7'), { token: null, ws: 7, win: null, cleanHash: '#ws=7' });
  assert.deepEqual(parseLaunchFragment('#token=%E0%A4%A&ws=auto'), { token: null, ws: 'auto', win: null, cleanHash: '#ws=auto' });

  // parseTokenFragment stays backward-compatible
  assert.equal(parseTokenFragment(`#token=${tok}&ws=3`), tok);
  assert.equal(parseTokenFragment(`#ws=3&token=${tok}`), tok);

  // URL and cleanHash builders
  assert.equal(
    buildWsLaunchUrl('http://127.0.0.1:18765', '/', tok, 3),
    `http://127.0.0.1:18765/#token=${tok}&ws=3`,
  );
  assert.equal(
    buildWsLaunchUrl('http://127.0.0.1:18765', '/', tok, 3, true),
    `http://127.0.0.1:18765/#token=${tok}&ws=3&mse=1`,
  );
  assert.equal(
    buildWsLaunchUrl('https://box.ts.net', '/cast/', tok, 'auto'),
    `https://box.ts.net/cast/#token=${tok}&ws=auto`,
  );
  assert.equal(
    buildWsLaunchUrl('https://box.ts.net', '/cast/', tok, 'auto', true),
    `https://box.ts.net/cast/#token=${tok}&ws=auto&mse=1`,
  );
  assert.equal(buildWsCleanHash(null, false), '');
  assert.equal(buildWsCleanHash(null, true), '#mse=1');
  assert.equal(buildWsCleanHash(2, false), '#ws=2');
  assert.equal(buildWsCleanHash('auto', true), '#ws=auto&mse=1');
});

test('proto v1.3: validateControlMessage accepts multi-workspace fields and rejects malformed values', () => {
  const valid = [
    {
      t: 'client_hello', v: 1, auth: '0123456789abcdef0123456789abcdef',
      profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      vw: 1280, vh: 800, dpr: 1.5, clientId: 'a1b2c3d4e5f60718', mode: 'workspace', ws: 0,
    },
    {
      t: 'client_hello', v: 1, auth: '0123456789abcdef0123456789abcdef',
      profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      clientId: 'a1b2c3d4e5f60718', mode: 'workspace', ws: 9,
    },
    {
      t: 'server_hello', v: 1, profile: 'atlas-hevc', emitter: 'oronix',
      features: ['ime', 'viewport', 'active-set', 'launcher', 'fanout', 'workspaces'], ws: 2,
    },
    {
      t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
      features: ['ime'], // omitted ws for older emitter
    },
    makeLayout(1, [
      makeTile(1, { ws: 1 }),
      makeTile(2, { ws: 9, streamId: 0 }),
      makeTile(3), // omitted ws -> defaults to 1
    ], [1, 1, 2, 9]),
    makeLayout(2, [], [], false),
    { t: 'viewport', w: 1440, h: 900, dpr: 2.0, cols: 1, visible: [], mode: 'workspace', ws: 2 },
    { t: 'viewport', w: 1440, h: 900, dpr: 2.0, cols: 2, visible: [1, 2], mode: 'workspace', ws: 1 },
    { t: 'app_launch', instId: 'debian', appKey: 'foot', ws: 4 },
    { t: 'app_launch', instId: 'debian', appKey: 'foot' },
    { t: 'win_ctrl', winId: 3, op: 'move_ws', ws: 2 },
    { t: 'win_ctrl', winId: 3, op: 'focus', focused: true },
    { t: 'error', code: 4004, msg: 'max_clients' },
  ];

  for (const m of valid) {
    assert.deepEqual(validateControlMessage(m), m, `validate ${m.t}`);
    assert.deepEqual(parseControlMessage(JSON.stringify(m)), m, `parse ${m.t}`);
    assert.deepEqual(parseServerMessage(JSON.stringify(m)), m, `serverParse ${m.t}`);
  }

  const baseHello = {
    t: 'client_hello', v: 1, auth: 'abc', profiles: ['atlas-h264'],
    maxStreams: 4, maxTexSize: 4096, maxFps: 60,
  };
  for (const bad of [-1, 10, 1.5, '1', null]) {
    assert.equal(validateControlMessage({ ...baseHello, ws: bad }), null, `client_hello.ws=${bad}`);
  }

  const baseServerHello = { t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix', features: ['workspaces'] };
  for (const bad of [0, -1, 10, 2.5, '2', null]) {
    assert.equal(validateControlMessage({ ...baseServerHello, ws: bad }), null, `server_hello.ws=${bad}`);
  }

  for (const bad of [[0], [10], [1.5], ['1'], '1', null]) {
    assert.equal(validateControlMessage({ t: 'layout', epoch: 1, gutter: 64, streams: [], tiles: [], wsViewers: bad }), null);
  }
  for (const bad of [0, 10, 1.5, '1', null]) {
    assert.equal(validateControlMessage({ t: 'layout', epoch: 1, gutter: 64, streams: [], tiles: [{ ...makeTile(1, { streamId: 0 }), ws: bad }] }), null);
    assert.equal(validateControlMessage({ t: 'viewport', w: 1280, h: 800, dpr: 1, cols: 1, visible: [], ws: bad }), null);
    assert.equal(validateControlMessage({ t: 'app_launch', instId: 'debian', appKey: 'foot', ws: bad }), null);
    assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'move_ws', ws: bad }), null);
  }
  // move_ws REQUIRES ws
  assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'move_ws' }), null);
});

// ---------------------------------------------------------------------------
// 2. Session v1.3 Handshake (client_hello.ws, server_hello.ws, 4004 fatal)
// ---------------------------------------------------------------------------

test('session v1.3: client_hello.ws (0..9), server_hello.ws -> _ws, 4004 fatal, and codec sync', () => {
  assert.equal(WS_CLOSE_MAX_CLIENTS, 4004);
  const s = createSession();
  assert.equal(s._ws, 0);
  const baseCaps = { profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60 };

  // ws: 0 MUST be emitted (requests server auto-assign)
  const helloAuto = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', {
    ...baseCaps, vw: 1280, vh: 800, dpr: 1.5, clientId: 'a1b2c3d4e5f60718', mode: 'workspace', ws: 0,
  }, 1000);
  assert.equal(helloAuto.ws, 0);
  assert.equal(helloAuto.mode, 'workspace');
  assert.ok(validateControlMessage(helloAuto));

  // ws: 5 emitted
  const helloDirect = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', {
    ...baseCaps, clientId: 'a1b2c3d4e5f60718', mode: 'workspace', ws: 5,
  }, 1000);
  assert.equal(helloDirect.ws, 5);
  assert.ok(validateControlMessage(helloDirect));

  // Out-of-range or omitted ws is not emitted
  const helloOmit = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', { ...baseCaps, ws: 10 }, 1000);
  assert.equal('ws' in helloOmit, false);

  // server_hello assigns ws: 3
  sessionOnControl(s, {
    t: 'server_hello', v: 1, profile: 'atlas-hevc', emitter: 'oronix',
    features: ['ime', 'viewport', 'active-set', 'launcher', 'fanout', 'workspaces'], ws: 3,
  }, 1050);
  assert.equal(s._state, 'connected');
  assert.equal(s._ws, 3);
  assert.equal(sessionHasFeature(s, 'workspaces'), true);

  // Older server omitting ws resets _ws to 0
  sessionOnControl(s, {
    t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix', features: ['ime'],
  }, 1060);
  assert.equal(s._ws, 0);

  // 4004 max_clients is fatal and resets _ws
  const ctrl = sessionOnControl(s, { t: 'error', code: 4004, msg: 'max_clients' }, 1100);
  assert.equal(ctrl.fatal, true);
  assert.equal(s._closeCode, 4004);
  sessionOnClose(s, 4004, 'max_clients');
  assert.equal(s._state, 'error');
  assert.equal(s._ws, 0);
  assert.equal(sessionHasFeature(s, 'workspaces'), false);

  sessionBeginConnect(s);
  assert.equal(s._state, 'connecting');
  assert.equal(s._ws, 0);

  // Codec sync on mid-stream HEVC <-> H.264 switch
  s._profile = 'atlas-hevc';
  sessionSyncCodec(s, 'avc1.640033');
  assert.equal(s._profile, 'atlas-h264');
  sessionSyncCodec(s, 'hvc1.1.6.L123.B0');
  assert.equal(s._profile, 'atlas-hevc');
});

// ---------------------------------------------------------------------------
// 3. Layout Multi-Workspace Filtering, Focus Isolation & Per-WS Memory
// ---------------------------------------------------------------------------

test('layout v1.3: workspace filtering, enteredActiveWs focus isolation, shiftLeft, empty WS, and per-WS memory', () => {
  const lay = createLayoutState();
  assert.equal(lay._wsFilter, 0);
  assert.equal(setActiveWorkspace(lay, 1, VP), true);
  assert.equal(lay._wsFilter, 1);
  assert.equal(setActiveWorkspace(lay, 1, VP), false); // no-op
  assert.equal(setActiveWorkspace(lay, 0, VP), false); // invalid
  assert.equal(setActiveWorkspace(lay, 10, VP), false); // invalid

  // Initial layout: 3 windows in WS 1 (10, 20, 30; win 10 omits ws -> defaults to 1) and 1 window in WS 2 (40)
  commitLayout(lay, makeLayout(1, [
    makeTile(10, { focused: false }),
    makeTile(20, { ws: 1, focused: true }),
    makeTile(30, { ws: 1, focused: false }),
    makeTile(40, { ws: 2, focused: false }),
  ], [1, 2]), VP);

  assert.deepEqual(lay._wsViewers, [1, 2]);
  assert.equal(lay._wins.get(10)?.ws, 1);
  assert.equal(lay._wins.get(40)?.ws, 2);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [10, 20, 30]);
  assert.deepEqual(getAllWindows(lay).map((w) => w.winId), [10, 20, 30, 40]);
  assert.equal(getFocusedWinId(lay), 20);
  assert.deepEqual(getVisibleWinIds(lay, VP), [20]);
  assert.equal(lay._scrollIdx, 1);

  // Focusing a window in another workspace fails cleanly
  assert.equal(focusWindow(lay, 40, VP), false);
  assert.equal(getFocusedWinId(lay), 20);

  // Enable 2-col mode in WS 1 -> shows [20, 30]
  assert.equal(setColumnMode(lay, 2, VP), 2);
  assert.deepEqual(getVisibleWinIds(lay, VP), [20, 30]);

  // New window 50 opens in WS 2 (with server focused: true) -> MUST NOT steal focus or scroll in WS 1!
  commitLayout(lay, makeLayout(2, [
    makeTile(10, { ws: 1 }),
    makeTile(20, { ws: 1 }),
    makeTile(30, { ws: 1 }),
    makeTile(40, { ws: 2 }),
    makeTile(50, { ws: 2, focused: true }),
  ], [1, 2]), VP);
  assert.equal(getFocusedWinId(lay), 20);
  assert.equal(lay._scrollIdx, 1);
  assert.deepEqual(getVisibleWinIds(lay, VP), [20, 30]);

  // Moving window 10 (left of scrollIdx=1) from WS 1 -> WS 2 shifts scrollIdx 1 -> 0 so [20, 30] stay in view!
  commitLayout(lay, makeLayout(3, [
    makeTile(10, { ws: 2 }),
    makeTile(20, { ws: 1 }),
    makeTile(30, { ws: 1 }),
    makeTile(40, { ws: 2 }),
    makeTile(50, { ws: 2 }),
  ], [1, 2]), VP);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [20, 30]);
  assert.equal(lay._scrollIdx, 0);
  assert.deepEqual(getVisibleWinIds(lay, VP), [20, 30]);
  assert.equal(getFocusedWinId(lay), 20);

  // Moving window 40 from WS 2 -> WS 1 enters active WS -> auto-focuses & scrolls to 40!
  commitLayout(lay, makeLayout(4, [
    makeTile(10, { ws: 2 }),
    makeTile(20, { ws: 1 }),
    makeTile(30, { ws: 1 }),
    makeTile(40, { ws: 1 }),
    makeTile(50, { ws: 2 }),
  ], [1, 2]), VP);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [20, 30, 40]);
  assert.equal(getFocusedWinId(lay), 40);
  assert.deepEqual(getVisibleWinIds(lay, VP), [30, 40]);
  assert.equal(lay._scrollIdx, 1);

  // Switch to WS 2 -> saves WS 1 [scrollIdx=1, focusedId=40]; WS 2 has [10, 50]
  assert.equal(setActiveWorkspace(lay, 2, VP), true);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [10, 50]);
  assert.equal(getEffectiveCols(lay, VP), 2);
  assert.equal(focusWindow(lay, 10, VP), true);
  assert.equal(getFocusedWinId(lay), 10);

  // Switch to empty WS 3 -> 0 windows, focusedId=null, scrollIdx=0, visible=[], effCols=1
  assert.equal(setActiveWorkspace(lay, 3, VP), true);
  assert.deepEqual(getOrderedWindows(lay), []);
  assert.deepEqual(getVisibleWinIds(lay, VP), []);
  assert.equal(getFocusedWinId(lay), null);
  assert.equal(lay._scrollIdx, 0);
  assert.equal(getEffectiveCols(lay, VP), 1);
  assert.equal(scrollColumns(lay, 1, VP), false);

  // Layout update while on empty WS 3 keeps focusedId=null, scrollIdx=0
  commitLayout(lay, makeLayout(5, [
    makeTile(10, { ws: 2 }),
    makeTile(20, { ws: 1 }),
    makeTile(30, { ws: 1 }),
    makeTile(40, { ws: 1 }),
    makeTile(50, { ws: 2 }),
  ], [3]), VP);
  assert.equal(getFocusedWinId(lay), null);
  assert.equal(lay._scrollIdx, 0);
  assert.deepEqual(getVisibleWinIds(lay, VP), []);

  // Switch back to WS 1 -> restores saved [scrollIdx=1, focusedId=40]
  assert.equal(setActiveWorkspace(lay, 1, VP), true);
  assert.equal(getFocusedWinId(lay), 40);
  assert.equal(lay._scrollIdx, 1);
  assert.deepEqual(getVisibleWinIds(lay, VP), [30, 40]);

  // Switch to WS 2 -> restores saved focusedId=10
  assert.equal(setActiveWorkspace(lay, 2, VP), true);
  assert.equal(getFocusedWinId(lay), 10);

  // Remove all windows in WS 2 while viewing WS 2 -> becomes empty cleanly
  commitLayout(lay, makeLayout(6, [makeTile(20, { ws: 1 })], [2]), VP);
  assert.deepEqual(getOrderedWindows(lay), []);
  assert.deepEqual(getVisibleWinIds(lay, VP), []);
  assert.equal(getFocusedWinId(lay), null);
  assert.equal(lay._scrollIdx, 0);

  // Switch back to WS 1 after saved focused window 40 closed -> reconciles to remaining window 20
  assert.equal(setActiveWorkspace(lay, 1, VP), true);
  assert.equal(getFocusedWinId(lay), 20);
  assert.equal(clampScroll(lay, VP), 0);
  assert.deepEqual(getVisibleWinIds(lay, VP), [20]);

  // resetLayout clears windows, viewers, and memory while preserving _wsFilter
  resetLayout(lay);
  assert.equal(lay._wsFilter, 1);
  assert.deepEqual(lay._wsViewers, []);
  assert.equal(lay._wsMem.size, 0);
  assert.equal(getFocusedWinId(lay), null);
});

// ---------------------------------------------------------------------------
// 4. clientId Persistence & BroadcastChannel Duplicate-Tab Claim Probe
// ---------------------------------------------------------------------------

test('workspace: getOrCreateClientId & resolveClientIdWithBroadcast separate Duplicate Tab from F5 reload and +WS popup', async () => {
  assert.equal(isValidClientId('0123456789abcdef'), true);
  assert.equal(isValidClientId('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidClientId('0123456789abcde'), false);
  assert.equal(isValidClientId('0123456789ABCDEF'), false);

  const hub = makeBroadcastHub();

  // 1. Fresh Tab 1 (window.name === '') -> 0ms delay, mints cid, writes storage + window.name, arms responder
  const st1 = makeMockStorage();
  const win1: NameCarrier = { name: '' };
  const t0 = Date.now();
  const r1 = await resolveClientIdWithBroadcast(st1, win1, hub.createChannel, 40);
  const dtFresh = Date.now() - t0;
  assert.equal(isValidClientId(r1.cid), true);
  assert.equal(r1.wasDuplicate, false);
  assert.equal(st1.data.get(CLIENT_ID_STORAGE_KEY), r1.cid);
  assert.equal(win1.name, WIN_CID_PREFIX + r1.cid);
  assert.ok(dtFresh < 30, `fresh tab must skip probe delay (took ${dtFresh}ms)`);
  assert.equal(hub.activeCount(), 1);

  // 2. +WS popup (window.open clones sessionStorage, resets window.name = '') -> 0ms delay, distinct cid, Tab 1 untouched
  const stPopup = makeMockStorage({ [CLIENT_ID_STORAGE_KEY]: r1.cid });
  const winPopup: NameCarrier = { name: '' };
  const rPopup = await resolveClientIdWithBroadcast(stPopup, winPopup, hub.createChannel, 40);
  assert.equal(isValidClientId(rPopup.cid), true);
  assert.notEqual(rPopup.cid, r1.cid);
  assert.equal(rPopup.wasDuplicate, false);
  assert.equal(st1.data.get(CLIENT_ID_STORAGE_KEY), r1.cid);
  rPopup.close();

  // 3. Chrome "Duplicate Tab" of live Tab 1: BOTH sessionStorage AND window.name are cloned!
  //    Live Tab 1 replies { t: 'in_use', cid } immediately -> Duplicate Tab mints fresh cid & wasDuplicate: true!
  const stDup = makeMockStorage({ [CLIENT_ID_STORAGE_KEY]: r1.cid });
  const winDup: NameCarrier = { name: WIN_CID_PREFIX + r1.cid };
  const rDup = await resolveClientIdWithBroadcast(stDup, winDup, hub.createChannel, 50);
  assert.equal(rDup.wasDuplicate, true);
  assert.equal(isValidClientId(rDup.cid), true);
  assert.notEqual(rDup.cid, r1.cid);
  assert.equal(stDup.data.get(CLIENT_ID_STORAGE_KEY), rDup.cid);
  assert.equal(winDup.name, WIN_CID_PREFIX + rDup.cid);
  assert.equal(st1.data.get(CLIENT_ID_STORAGE_KEY), r1.cid);

  // 3b. Duplicating the Duplicate Tab ALSO detects live rDup because rDup armed its responder!
  const stDup2 = makeMockStorage({ [CLIENT_ID_STORAGE_KEY]: rDup.cid });
  const winDup2: NameCarrier = { name: WIN_CID_PREFIX + rDup.cid };
  const rDup2 = await resolveClientIdWithBroadcast(stDup2, winDup2, hub.createChannel, 50);
  assert.equal(rDup2.wasDuplicate, true);
  assert.notEqual(rDup2.cid, rDup.cid);
  assert.notEqual(rDup2.cid, r1.cid);
  rDup2.close();
  rDup.close();

  // 4. Same-tab F5 reload: Tab 1 unloads (closes channel), reloaded page has same sessionStorage + window.name,
  //    probe gets NO reply -> keeps exact same cid & wasDuplicate: false!
  r1.close();
  assert.equal(hub.activeCount(), 0);
  const rReload = await resolveClientIdWithBroadcast(st1, win1, hub.createChannel, 15);
  assert.equal(rReload.wasDuplicate, false);
  assert.equal(rReload.cid, r1.cid);
  rReload.close();

  // 5. Fallback when BroadcastChannel is unavailable or throws, plus sync getOrCreateClientId edge cases
  const rNoCh = await resolveClientIdWithBroadcast(st1, win1, null, 25);
  assert.equal(rNoCh.cid, r1.cid);
  assert.equal(rNoCh.wasDuplicate, false);
  const rThrowCh = await resolveClientIdWithBroadcast(st1, win1, () => { throw new Error('denied'); }, 25);
  assert.equal(rThrowCh.cid, r1.cid);
  assert.equal(rThrowCh.wasDuplicate, false);

  // Cleared storage + valid window.name recovers cid synchronously & via resolveClientIdWithBroadcast
  const cleared = makeMockStorage();
  assert.equal(getOrCreateClientId(cleared, win1), r1.cid);
  assert.equal(cleared.data.get(CLIENT_ID_STORAGE_KEY), r1.cid);
  const rRec = await resolveClientIdWithBroadcast(makeMockStorage(), win1, null, 25);
  assert.equal(rRec.cid, r1.cid);
  assert.equal(rRec.wasDuplicate, false);

  // Throwing storage & window fall back gracefully
  const throwSt: SimpleStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  const throwWin = {
    get name(): string { throw new Error('blocked'); },
    set name(_v: string) { throw new Error('blocked'); },
  };
  assert.equal(isValidClientId(getOrCreateClientId(throwSt, throwWin)), true);
  const rThrowEnv = await resolveClientIdWithBroadcast(throwSt, throwWin, null, 25);
  assert.equal(isValidClientId(rThrowEnv.cid), true);
});

test('workspace P0-3: sessionStorage aq_tok helpers & 100ms BroadcastChannel default timeout for slow Duplicate Tab', async () => {
  assert.equal(SESSION_TOKEN_STORAGE_KEY, 'aq_tok');
  assert.equal(DEFAULT_CID_PROBE_TIMEOUT_MS, 100);

  // 1. read/write/clear with standard removeItem
  const st = makeMockStorage();
  assert.equal(readSessionToken(st), null);
  writeSessionToken('  0123456789abcdef0123456789abcdef  ', st);
  assert.equal(st.data.get('aq_tok'), '0123456789abcdef0123456789abcdef');
  assert.equal(readSessionToken(st), '0123456789abcdef0123456789abcdef');
  clearSessionToken(st);
  assert.equal(st.data.has('aq_tok'), false);
  assert.equal(readSessionToken(st), null);

  // 2. clearSessionToken falls back cleanly when removeItem is absent
  const stNoRm = makeMockStorage({}, false);
  writeSessionToken('deadbeefdeadbeefdeadbeefdeadbeef', stNoRm);
  assert.equal(readSessionToken(stNoRm), 'deadbeefdeadbeefdeadbeefdeadbeef');
  clearSessionToken(stNoRm);
  assert.equal(readSessionToken(stNoRm), null);

  // 3. Rejects empty / whitespace tokens and handles null / throwing storage defensively
  writeSessionToken('', st);
  writeSessionToken('   ', st);
  writeSessionToken('bad token', st);
  assert.equal(readSessionToken(st), null);
  assert.equal(readSessionToken(makeMockStorage({ aq_tok: 'bad token' })), null);
  assert.equal(readSessionToken(null), null);
  writeSessionToken('0123456789abcdef0123456789abcdef', null);
  clearSessionToken(null);
  const throwSt: SimpleStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
  };
  assert.equal(readSessionToken(throwSt), null);
  assert.doesNotThrow(() => writeSessionToken('0123456789abcdef0123456789abcdef', throwSt));
  assert.doesNotThrow(() => clearSessionToken(throwSt));

  // 4. Default 100ms timeout catches a busy Tab 1 that takes ~40ms to reply (would fail under old 25ms)
  const slowChannels = new Set<any>();
  class SlowPeerCh implements BroadcastChannelLike {
    onmessage: ((ev: { data: any }) => void) | null = null;
    closed = false;
    constructor() { slowChannels.add(this); }
    postMessage(msg: any) {
      if (this.closed) return;
      const peers = [...slowChannels];
      setTimeout(() => {
        for (const p of peers) if (p !== this && !p.closed && p.onmessage) p.onmessage({ data: structuredClone(msg) });
      }, 20); // 20ms each way = ~40ms RTT (> old 25ms, < new 100ms)
    }
    close() { this.closed = true; slowChannels.delete(this); }
  }
  const st1 = makeMockStorage();
  const win1: NameCarrier = { name: '' };
  const tab1 = await resolveClientIdWithBroadcast(st1, win1, () => new SlowPeerCh());
  const stDup = makeMockStorage({ [CLIENT_ID_STORAGE_KEY]: tab1.cid });
  const winDup: NameCarrier = { name: WIN_CID_PREFIX + tab1.cid };
  const tabDup = await resolveClientIdWithBroadcast(stDup, winDup, () => new SlowPeerCh());
  assert.equal(tabDup.wasDuplicate, true, '40ms peer reply must still be caught within default 100ms probe');
  assert.notEqual(tabDup.cid, tab1.cid);
  tabDup.close();
  tab1.close();
});

// ---------------------------------------------------------------------------
// 5. Workspace Pill Visibility, Peer Viewers, Next Free WS & Eviction Helpers
// ---------------------------------------------------------------------------

test('workspace: computeVisibleWorkspaceIds, countPeerViewers, countWindowsInWs, pickNextFreeWorkspace, isTileEvicted', () => {
  // Always shows 1..4 even when empty
  assert.deepEqual(computeVisibleWorkspaceIds(1, [], [1]), [1, 2, 3, 4]);
  // Dynamically adds 5..9 for activeWs, occupied WS, and peer-viewed WS (sorted, deduplicated)
  assert.deepEqual(
    computeVisibleWorkspaceIds(6, [{ ws: 1 }, { ws: 8 }, { ws: 8 }], [1, 5, 6, 9]),
    [1, 2, 3, 4, 5, 6, 8, 9],
  );

  // countPeerViewers handles multiplicity and self-exclusion
  assert.equal(countPeerViewers(1, 1, [1]), 0);
  assert.equal(countPeerViewers(1, 1, [1, 1]), 1);
  assert.equal(countPeerViewers(1, 1, [1, 1, 1, 2]), 2);
  assert.equal(countPeerViewers(2, 1, [1, 1, 2]), 1);
  assert.equal(countPeerViewers(3, 1, [1, 1, 2]), 0);
  assert.equal(countPeerViewers(4, 4, []), 0); // clamped >= 0

  // countWindowsInWs
  const wins = [{ ws: 1 }, { ws: 1 }, { ws: 3 }, { ws: 0 }]; // invalid 0 defaults to 1
  assert.equal(countWindowsInWs(1, wins), 3);
  assert.equal(countWindowsInWs(2, wins), 0);
  assert.equal(countWindowsInWs(3, wins), 1);

  // pickNextFreeWorkspace:
  // 1) prefers lowest 1..9 (!= activeWs) with 0 windows AND 0 viewers
  assert.equal(pickNextFreeWorkspace(1, [{ ws: 1 }], [1]), 2);
  assert.equal(pickNextFreeWorkspace(1, [{ ws: 1 }, { ws: 2 }], [1, 3]), 4);
  assert.equal(pickNextFreeWorkspace(2, [{ ws: 2 }], [2]), 1);
  // 2) when every non-active WS has a window, prefers lowest != activeWs with 0 viewers
  const allOccupied = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((ws) => ({ ws }));
  assert.equal(pickNextFreeWorkspace(1, allOccupied, [1, 2, 3]), 4);
  // 3) when every WS is both occupied and viewed, falls back to lowest != activeWs
  const allViewed = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  assert.equal(pickNextFreeWorkspace(1, allOccupied, allViewed), 2);
  assert.equal(pickNextFreeWorkspace(3, allOccupied, allViewed), 1);

  // isTileEvicted
  assert.equal(isTileEvicted(makeTile(1, { streamId: 0 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 0, h: 480 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 640, h: 0 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 640, h: 480 })), false);
  assert.equal(isTileEvicted(null), false);
});

// ---------------------------------------------------------------------------
// 6. DOM Input Workspace Shortcuts (Alt+Shift+Digit1..9 & Ctrl+Alt+Shift+Digit1..9)
// ---------------------------------------------------------------------------

test('dom_input v1.3: Alt+Shift+1..9 switches WS, Ctrl+Alt+Shift+1..9 moves WS, swallows keyup, preserves Alt+1 & Alt+[/]', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window };

  class FakeTarget {
    _ls = new Map<string, ((e: any) => void)[]>();
    addEventListener(ev: string, fn: (e: any) => void) {
      let a = this._ls.get(ev);
      if (!a) this._ls.set(ev, (a = []));
      a.push(fn);
    }
    dispatchEvent(e: any) {
      for (const fn of this._ls.get(e.type) ?? []) fn(e);
      return true;
    }
  }
  class FakeEl extends FakeTarget {
    tagName: string;
    parentElement: any = null;
    children: any[] = [];
    classList = { toggle: () => false, contains: () => false };
    style: Record<string, string> = {};
    textContent = '';
    value = '';
    width = 640;
    height = 480;
    onclick: any = null;
    constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
    append(...els: any[]) { for (const e of els) { e.parentElement = this; this.children.push(e); } }
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 480 }; }
    setPointerCapture() {}
    focus() {}
    blur() {}
  }

  const fakeDoc = new FakeTarget() as any;
  fakeDoc.pointerLockElement = null;
  fakeDoc.activeElement = null;
  fakeDoc.hidden = false;
  fakeDoc.createElement = (tag: string) => new FakeEl(tag);
  const fakeWin = new FakeTarget() as any;
  fakeWin.isSecureContext = false;
  fakeWin.innerWidth = 1280;
  fakeWin.innerHeight = 800;

  g.document = fakeDoc;
  g.window = fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts?ws3=1');
    const sent: any[] = [];
    const lay = createLayoutState();
    setActiveWorkspace(lay, 1, VP);
    commitLayout(lay, makeLayout(1, [makeTile(7, { ws: 1, focused: true })], [1]), VP);

    const wsEl = new FakeEl('div');
    const col = new FakeEl('div') as any; col._id = 7;
    const cv = new FakeEl('canvas');
    const evOverlay = new FakeEl('div');
    const evBtn = new FakeEl('button');
    evOverlay.append(evBtn);
    col.append(cv, evOverlay);
    wsEl.append(col);

    let blocked = false;
    const navCalls: number[] = [];
    const scrollCalls: number[] = [];
    const switchCalls: number[] = [];
    const moveCalls: number[] = [];
    dom.initInput(
      (m) => sent.push(m),
      lay,
      () => {},
      () => blocked,
      (d) => { navCalls.push(d); },
      (d) => { scrollCalls.push(d); },
      wsEl as any,
      new FakeEl('textarea') as any,
      new FakeEl('div') as any,
      () => {},
      (ws) => { dom.releaseAllKeys(); switchCalls.push(ws); },
      (ws) => { dom.releaseAllKeys(); moveCalls.push(ws); },
    );

    const fireKey = (type: 'keydown' | 'keyup', props: Record<string, any>) => {
      let prevented = false;
      fakeWin.dispatchEvent({
        type, key: '!', code: 'Digit1', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false,
        repeat: false, isComposing: false, keyCode: 49, timeStamp: 10,
        preventDefault() { prevented = true; },
        getModifierState: () => false,
        ...props,
      });
      return prevented;
    };

    // 1. Alt+Shift+Digit1..Digit9 (even with ev.key === '!' / '¡') switches WS & swallows keydown + keyup!
    assert.equal(fireKey('keydown', { code: 'Digit1', key: '!', altKey: true, shiftKey: true }), true);
    assert.equal(fireKey('keydown', { code: 'Digit1', key: '!', altKey: true, shiftKey: true, repeat: true }), true);
    assert.equal(fireKey('keyup', { code: 'Digit1', key: '!', altKey: true, shiftKey: true }), true);
    assert.equal(fireKey('keydown', { code: 'Digit9', key: '(', altKey: true, shiftKey: true }), true);
    assert.equal(fireKey('keyup', { code: 'Digit9', key: '(', altKey: true, shiftKey: true }), true);
    assert.deepEqual(switchCalls, [1, 9]);
    assert.deepEqual(moveCalls, []);
    assert.equal(sent.filter((m) => m.t === 'key').length, 0, 'Alt+Shift+Digit must not leak to Linux app');

    // 2. Ctrl+Alt+Shift+Digit2..Digit8 moves focused window & swallows keydown + keyup!
    assert.equal(fireKey('keydown', { code: 'Digit2', key: '@', ctrlKey: true, altKey: true, shiftKey: true }), true);
    assert.equal(fireKey('keydown', { code: 'Digit2', key: '@', ctrlKey: true, altKey: true, shiftKey: true, repeat: true }), true);
    assert.equal(fireKey('keyup', { code: 'Digit2', key: '@', ctrlKey: true, altKey: true, shiftKey: true }), true);
    assert.deepEqual(moveCalls, [2]);
    assert.equal(sent.filter((m) => m.t === 'key').length, 0, 'Ctrl+Alt+Shift+Digit must not leak to Linux app');

    // 3. Alt+Digit1 (without Shift) and Meta+Alt+Shift+Digit3 pass through cleanly to Linux app
    sent.length = 0;
    assert.equal(fireKey('keydown', { code: 'Digit1', key: '1', altKey: true }), true);
    assert.equal(fireKey('keyup', { code: 'Digit1', key: '1', altKey: true }), true);
    assert.equal(fireKey('keydown', { code: 'Digit3', key: '#', altKey: true, shiftKey: true, metaKey: true }), true);
    assert.equal(fireKey('keyup', { code: 'Digit3', key: '#', altKey: true, shiftKey: true, metaKey: true }), true);
    assert.deepEqual(switchCalls, [1, 9]);
    assert.deepEqual(moveCalls, [2]);
    assert.equal(sent.filter((m) => m.t === 'key' && m.winId === 7).length, 4);

    // 4. Alt+BracketLeft/Right and Alt+Wheel continue navigating columns within current WS
    sent.length = 0;
    assert.equal(fireKey('keydown', { code: 'BracketLeft', key: '[', altKey: true }), true);
    assert.equal(fireKey('keyup', { code: 'BracketLeft', key: '[', altKey: true }), true);
    wsEl.dispatchEvent({
      type: 'wheel', target: cv, altKey: true, deltaX: 0, deltaY: 120, deltaMode: 0,
      clientX: 320, clientY: 240, timeStamp: 50, preventDefault() {},
    });
    assert.deepEqual(navCalls, [-1]);
    assert.deepEqual(scrollCalls, [1]);
    assert.equal(sent.length, 0);

    // 5. Blocked state prevents workspace shortcuts
    blocked = true;
    assert.equal(fireKey('keydown', { code: 'Digit4', key: '$', altKey: true, shiftKey: true }), false);
    assert.deepEqual(switchCalls, [1, 9]);
    blocked = false;

    // 6. P1-1 regression: switching into empty WS (#em sets isBlocked()=true) MUST still clear navSwallowed
    //    on keyup AND must NOT double-trigger a secondary window keydown fallback (via defaultPrevented)!
    let fallbackCalls = 0;
    const prevSwitch = switchCalls.length;
    const prevMove = moveCalls.length;
    const sentP1: any[] = [];
    let blockedP1 = false;
    const swP1: number[] = [];
    const mvP1: number[] = [];
    const fakeWin2 = new FakeTarget() as any;
    fakeWin2.isSecureContext = false;
    fakeWin2.innerWidth = 1280;
    fakeWin2.innerHeight = 800;
    g.window = fakeWin2;
    const domP1b = await import('../platform/dom_input.ts?ws4_p1=1');
    domP1b.initInput(
      (m) => sentP1.push(m),
      lay,
      () => {},
      () => blockedP1,
      () => {},
      () => {},
      wsEl as any,
      new FakeEl('textarea') as any,
      new FakeEl('div') as any,
      () => {},
      (ws) => { domP1b.releaseAllKeys(); blockedP1 = true; swP1.push(ws); },
      (ws) => { domP1b.releaseAllKeys(); blockedP1 = true; mvP1.push(ws); },
    );
    fakeWin2.addEventListener('keydown', (e: any) => {
      if (e.defaultPrevented) return;
      if (blockedP1 && e.altKey && e.shiftKey && /^Digit([1-9])$/.test(e.code)) fallbackCalls++;
    });
    const fireKey2 = (type: 'keydown' | 'keyup', props: Record<string, any>) => {
      const ev = {
        type, key: '2', code: 'Digit2', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false,
        repeat: false, isComposing: false, keyCode: 50, timeStamp: 10, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        getModifierState: () => false,
        ...props,
      };
      fakeWin2.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    // Alt+Shift+Digit2 transitions into empty WS (blockedP1 flips false -> true during onSwitchWs!)
    assert.equal(fireKey2('keydown', { code: 'Digit2', key: '@', altKey: true, shiftKey: true }), true);
    assert.equal(blockedP1, true);
    assert.deepEqual(swP1, [2]);
    assert.equal(fallbackCalls, 0, 'main.ts fallback must not double-handle defaultPrevented event');
    // Releasing Digit2 while blockedP1===true MUST still clear navSwallowed!
    assert.equal(fireKey2('keyup', { code: 'Digit2', key: '@', altKey: true, shiftKey: true }), true);
    assert.equal(sentP1.length, 0);
    // Returning to non-empty WS and typing normal '2' sends BOTH keydown AND keyup (no stuck key!)
    blockedP1 = false;
    assert.equal(fireKey2('keydown', { code: 'Digit2', key: '2' }), true);
    assert.equal(fireKey2('keyup', { code: 'Digit2', key: '2' }), true);
    assert.deepEqual(sentP1.map((m) => [m.code, m.down]), [[3, true], [3, false]]);

    // Same for Ctrl+Alt+Shift+Digit3 moving last window out -> blockedP1 flips true -> keyup still clears navSwallowed
    sentP1.length = 0;
    assert.equal(fireKey2('keydown', { code: 'Digit3', key: '#', ctrlKey: true, altKey: true, shiftKey: true }), true);
    assert.equal(blockedP1, true);
    assert.deepEqual(mvP1, [3]);
    assert.equal(fireKey2('keyup', { code: 'Digit3', key: '#', ctrlKey: true, altKey: true, shiftKey: true }), true);
    blockedP1 = false;
    assert.equal(fireKey2('keydown', { code: 'Digit3', key: '3' }), true);
    assert.equal(fireKey2('keyup', { code: 'Digit3', key: '3' }), true);
    assert.deepEqual(sentP1.map((m) => [m.code, m.down]), [[4, true], [4, false]]);
    assert.equal(switchCalls.length, prevSwitch);
    assert.equal(moveCalls.length, prevMove);
    g.window = fakeWin;

    // 7. Per-column .ev evicted overlay clicks leak ZERO pointer events to canvas/Linux app
    sent.length = 0;
    wsEl.dispatchEvent({
      type: 'pointerdown', target: evOverlay, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1,
      clientX: 100, clientY: 100, timeStamp: 60, preventDefault() {},
    });
    wsEl.dispatchEvent({
      type: 'pointerup', target: evBtn, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 0,
      clientX: 100, clientY: 100, timeStamp: 70, preventDefault() {},
    });
    assert.equal(sent.length, 0, 'per-column evicted overlay clicks must not leak pointer events');
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 7. Decoders: 60fps <-> 30fps 4K Guardrail Reset & Stale Callback Safety
// ---------------------------------------------------------------------------

test('decoders: WebCodecs and MSE pools reset on 60fps <-> 30fps change and ignore stale async callbacks', async () => {
  const g = globalThis as any;
  const orig = {
    VideoDecoder: g.VideoDecoder,
    document: g.document,
    window: g.window,
    ManagedMediaSource: g.ManagedMediaSource,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };

  const createdVDs: FakeVD[] = [];
  class FakeVD {
    state = 'unconfigured';
    decodeQueueSize = 0;
    closed = false;
    configuredCodec = '';
    cb: { output: (f: any) => void; error: (e: any) => void };
    constructor(cb: { output: (f: any) => void; error: (e: any) => void }) {
      this.cb = cb;
      createdVDs.push(this);
    }
    configure(c: { codec: string }) { this.configuredCodec = c.codec; this.state = 'configured'; }
    decode() {}
    close() { this.closed = true; this.state = 'closed'; }
  }
  g.document = { createElement: () => ({ getContext: () => null }), body: { append() {} } };
  g.window = {};
  g.VideoDecoder = FakeVD;

  try {
    const { WebCodecsDecoderPool } = await import('../platform/decoder_webcodecs.ts?ws3=1');
    const frames: { sid: number; ptsUs: number }[] = [];
    const keyReqs: { sid: number; r: string }[] = [];
    const wcPool = new WebCodecsDecoderPool(
      (sid, _f, ptsUs) => frames.push({ sid, ptsUs }),
      (sid, r) => keyReqs.push({ sid, r }),
      () => false,
    );

    wcPool.sync([{ id: 1, codec: 'hvc1.1.6.L123.B0', w: 3840, h: 2160, fps: 60 }]);
    assert.equal(createdVDs.length, 1);
    const vd1 = createdVDs[0];

    wcPool.sync([{ id: 1, codec: 'hvc1.1.6.L123.B0', w: 3840, h: 2160, fps: 30 }]);
    assert.equal(createdVDs.length, 2);
    assert.equal(vd1.closed, true);

    let staleFrameClosed = false;
    vd1.cb.output({ timestamp: 12345, close() { staleFrameClosed = true; } });
    assert.equal(staleFrameClosed, true);
    assert.equal(frames.length, 0);

    vd1.cb.error(new Error('stale'));
    assert.equal(createdVDs.length, 2);
    assert.equal(keyReqs.length, 0);

    createdVDs[1].cb.output({ timestamp: 22222, close() {} });
    assert.deepEqual(frames, [{ sid: 1, ptsUs: 22222 }]);
    wcPool.closeAll();

    const createdVideos: any[] = [];
    class FakeMMS extends EventTarget {
      static isTypeSupported = () => true;
      readyState = 'closed';
      addSourceBuffer() { return new EventTarget(); }
    }
    class FakeVideo extends EventTarget {
      muted = false; defaultMuted = false; playsInline = false; autoplay = false; disableRemotePlayback = false;
      style = { cssText: '' };
      srcObject: any = null;
      onerror: (() => void) | null = null;
      onloadeddata: (() => void) | null = null;
      oncanplay: (() => void) | null = null;
      setAttribute() {}
      removeAttribute() {}
      pause() {}
      load() {}
      remove() {}
    }
    g.document = { createElement: () => { const v = new FakeVideo(); createdVideos.push(v); return v; }, body: { append() {} } };
    g.ManagedMediaSource = FakeMMS;
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};

    const mseKeyReqs: string[] = [];
    const msePool = new MseDecoderPool(() => {}, (_sid, r) => mseKeyReqs.push(r), () => false);
    msePool.sync([{ id: 1, codec: 'avc1.640033', w: 3840, h: 2160, fps: 60 }]);
    msePool.sync([{ id: 1, codec: 'avc1.640033', w: 3840, h: 2160, fps: 30 }]);
    assert.equal(createdVideos.length, 2);
    createdVideos[0].onerror?.();
    assert.equal(mseKeyReqs.length, 0);
    msePool.closeAll();
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 8. v1.3 Unified Workspace Wiring Invariants
// ---------------------------------------------------------------------------

test('v1.3 wiring: package.json, spec, template.html, and main.ts unified workspace invariants', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.3.0');
  assert.match(pkg.scripts.test, /test\/workspace\.test\.ts/);
  assert.equal(pkg.scripts.test.includes('fanout.test.ts'), false);

  const spec = fs.readFileSync(new URL('../../spec/aquicast-v1.md', import.meta.url), 'utf8');
  assert.match(spec, /### 5\.8 Multi-Workspace/);
  assert.match(spec, /wsViewers/);
  assert.match(spec, /move_ws/);
  assert.match(spec, /visible: \[\]/);
  assert.match(spec, /aq_tok/);
  assert.match(spec, /100 ms/);
  assert.match(spec, /Alt\+Shift\+Digit1\.\.Digit9/);
  assert.match(spec, /Ctrl\+Alt\+Shift\+Digit1\.\.Digit9/);

  const html = fs.readFileSync(new URL('../template.html', import.meta.url), 'utf8');
  assert.match(html, /<div id=wsbar><\/div>/);
  assert.match(html, /\.ws\.peer::after/);
  assert.match(html, /\.ev\{position:absolute;inset:0;/);
  assert.match(html, /<div id=sw hidden><\/div>/);
  assert.match(html, /<div id=lim hidden><\/div>/);
  assert.equal(html.includes('id=wt'), false, 'old #wt single-window header must be removed');
  assert.equal(html.includes('id=ev'), false, 'old global #ev overlay must be replaced by per-column .ev');

  const mainSrc = fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
  assert.match(mainSrc, /resolveClientIdWithBroadcast\(undefined,\s*W\)/);
  assert.match(mainSrc, /readSessionToken\(\)/);
  assert.match(mainSrc, /writeSessionToken\(/);
  assert.match(mainSrc, /clearSessionToken\(\)/);
  assert.equal(mainSrc.includes('localStorage'), false, 'token must never be stored in localStorage');
  // P0-1: onFrame filters by live colsMap.has(t.winId), not historical tileWs(t)
  assert.match(mainSrc, /const onFrame = [\s\S]*?colsMap\.has\(t\.winId\)\) draw\(t\)/);
  // P0-2: flushVp guards !getLatestLayout(lay) and server_hello does not call schedVp(50)
  assert.match(mainSrc, /if \(!isOk\(\) \|\| !hasVp\(\) \|\| !getLatestLayout\(lay\)\) return;/);
  const serverHelloBlock = mainSrc.match(/msg\.t === 'server_hello'[\s\S]*?\} else if \(msg\.t === 'layout'\)/)?.[0] ?? '';
  assert.ok(serverHelloBlock.length > 0);
  assert.equal(serverHelloBlock.includes('schedVp'), false, 'server_hello must not send premature viewport before initial layout');
  // P1-1: global keydown fallback checks e.defaultPrevented
  assert.match(mainSrc, /on\(W,\s*'keydown',\s*\(e: KeyboardEvent\) => \{\s*if \(e\.defaultPrevented\) return;/);
  // P1-4: empty WS switch blurs server focus; Move window here tracks pendingFocusWinId
  assert.match(mainSrc, /else if \(prevFid != null\) wc\(prevFid,\s*'focus',\s*\{\s*focused:\s*false\s*\}\)/);
  assert.match(mainSrc, /if \(targetWs === myWs\) pendingFocusWinId = winId;/);
  // P1-5: tearOffWin opens popup BEFORE moveWinToWs
  assert.match(mainSrc, /const tearOffWin = [\s\S]*?if \(!openWsPopup\(targetWs\)\) return;\s*moveWinToWs\(winId,\s*targetWs\);/);
  // P2-1 & P2-2: evTm 250ms/1500ms wake-up gating and renderMoveWs syncLockUi()
  assert.match(mainSrc, /lay\._wins\.size > 4 && \(getLatestLayout\(lay\)\?\.streams\.length \?\? 0\) > 0 \? 250 : 1500/);
  assert.match(mainSrc, /hideSwitch\(\); moveWinToWs\(id, k\); syncLockUi\(\); focusIme\(\);/);
  assert.match(mainSrc, /hideSwitch\(\); tearOffWin\(id\); syncLockUi\(\); focusIme\(\);/);
  assert.match(mainSrc, /buildWsLaunchUrl\(L\.origin,\s*L\.pathname,\s*tok,\s*targetWs,\s*forceMse\)/);
  assert.match(mainSrc, /buildWsLaunchUrl\(L\.origin,\s*L\.pathname,\s*tok,\s*'auto',\s*forceMse\)/);
  assert.match(mainSrc, /pickNextFreeWorkspace\(/);
  assert.match(mainSrc, /computeVisibleWorkspaceIds\(/);
  assert.match(mainSrc, /countPeerViewers\(/);
  assert.match(mainSrc, /wc\(winId,\s*'move_ws',\s*\{\s*ws:\s*targetWs\s*\}\)/);
  assert.match(mainSrc, /t:\s*'app_launch',\s*instId:\s*a\.instId,\s*appKey:\s*a\.appKey,\s*ws:\s*myWs/);
  assert.match(mainSrc, /t:\s*'viewport',\s*w:\s*v\.w,\s*h:\s*v\.h,\s*dpr,\s*cols,\s*visible,\s*mode:\s*'workspace',\s*ws:\s*myWs/);
  assert.match(mainSrc, /Session limit reached \(4\/4\)/);
  assert.match(mainSrc, /Slot limit \(4\/4\) · Click to resume/);
  assert.match(mainSrc, /Move window here/);
  assert.match(mainSrc, /Pop out to new WS ↗/);
  assert.match(mainSrc, /Copy New-WS URL/);
  assert.match(mainSrc, /popup,width=1280,height=800/);
  assert.equal(mainSrc.includes("mode === 'window'"), false, 'old window mode UI fork must be removed');
  assert.equal(mainSrc.includes('emClosedBox'), false, 'old emClosedBox must be removed');
  assert.equal(mainSrc.includes('./core/fanout'), false, 'fanout import must be removed');
});
