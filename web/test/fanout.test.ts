import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildCleanHash, buildWindowLaunchUrl, CLIENT_ID_STORAGE_KEY, createFanoutState,
  fanoutMarkAwaitLaunch, fanoutOnDisconnect, fanoutOnLayout, fanoutPinWindow,
  fanoutSetAuto, fanoutSetWorkspace, getFanoutActiveWinId, getFanoutPinHint,
  getFanoutVisibleWinIds, getModalParentTitle, getOrCreateClientId, isDescendantOf,
  isTileEvicted, type SimpleStorage,
} from '../core/fanout.ts';
import { commitLayout, createLayoutState } from '../core/layout.ts';
import {
  isValidClientId, parseControlMessage, parseLaunchFragment, parseServerMessage,
  parseTokenFragment, validateControlMessage, WS_CLOSE_MAX_CLIENTS,
  type LayoutMsg, type LayoutTile,
} from '../core/proto.ts';
import {
  createSession, sessionBeginConnect, sessionHasFeature, sessionOnClose,
  sessionOnControl, sessionOnOpen,
} from '../core/session.ts';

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

const makeLayout = (epoch: number, tiles: LayoutTile[], hasStream = true): LayoutMsg => ({
  t: 'layout',
  epoch,
  gutter: 64,
  streams: hasStream && tiles.some((t) => t.streamId > 0)
    ? [{ id: 1, codec: 'avc1.640033', w: 2560, h: 1440, fps: 60 }]
    : [],
  tiles,
});

// ---------------------------------------------------------------------------
// 1. URL Fragment Parsing (parseLaunchFragment) & Launch URL Helpers
// ---------------------------------------------------------------------------

test('proto v1.2: parseLaunchFragment handles #token=, #win=3, #win=auto, order independence, mse=1, and token stripping', () => {
  const tok = '0123456789abcdef0123456789abcdef';

  assert.deepEqual(parseLaunchFragment(`#token=${tok}`), {
    token: tok, win: null, cleanHash: '',
  });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=3`), {
    token: tok, win: 3, cleanHash: '#win=3',
  });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=auto`), {
    token: tok, win: 'auto', cleanHash: '#win=auto',
  });
  // Reversed parameter order
  assert.deepEqual(parseLaunchFragment(`#win=3&token=${tok}`), {
    token: tok, win: 3, cleanHash: '#win=3',
  });
  assert.deepEqual(parseLaunchFragment(`#win=AUTO&token=${tok}`), {
    token: tok, win: 'auto', cleanHash: '#win=auto',
  });
  // Without token (e.g., after reload)
  assert.deepEqual(parseLaunchFragment('#win=3'), {
    token: null, win: 3, cleanHash: '#win=3',
  });
  assert.deepEqual(parseLaunchFragment('#win=auto'), {
    token: null, win: 'auto', cleanHash: '#win=auto',
  });
  // mse=1 preservation without keeping token=
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=3&mse=1`), {
    token: tok, win: 3, cleanHash: '#win=3&mse=1',
  });
  assert.deepEqual(parseLaunchFragment(`#mse=1&token=${tok}`), {
    token: tok, win: null, cleanHash: '#mse=1',
  });
  assert.deepEqual(parseLaunchFragment(`#mse=1&win=auto&token=${tok}`), {
    token: tok, win: 'auto', cleanHash: '#win=auto&mse=1',
  });
  // Invalid values sanitized; token ALWAYS stripped from cleanHash
  assert.deepEqual(parseLaunchFragment(''), { token: null, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment('#'), { token: null, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=0`), { token: tok, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=-2`), { token: tok, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment(`#token=${tok}&win=notanid`), { token: tok, win: null, cleanHash: '' });
  assert.deepEqual(parseLaunchFragment('#token=bad%20tok&win=7'), { token: null, win: 7, cleanHash: '#win=7' });
  assert.deepEqual(parseLaunchFragment('#token=%E0%A4%A&win=auto'), { token: null, win: 'auto', cleanHash: '#win=auto' });

  // parseTokenFragment stays backward-compatible
  assert.equal(parseTokenFragment(`#token=${tok}&win=3`), tok);
  assert.equal(parseTokenFragment(`#win=3&token=${tok}`), tok);

  // URL and cleanHash builders
  assert.equal(
    buildWindowLaunchUrl('http://127.0.0.1:18765', '/', tok, 3),
    `http://127.0.0.1:18765/#token=${tok}&win=3`,
  );
  assert.equal(
    buildWindowLaunchUrl('https://box.ts.net', '/cast/', tok, 'auto'),
    `https://box.ts.net/cast/#token=${tok}&win=auto`,
  );
  assert.equal(buildCleanHash(null, false), '');
  assert.equal(buildCleanHash(null, true), '#mse=1');
  assert.equal(buildCleanHash(3, false), '#win=3');
  assert.equal(buildCleanHash('auto', true), '#win=auto&mse=1');
});

// ---------------------------------------------------------------------------
// 2. clientId Validation & sessionStorage Persistence (getOrCreateClientId)
// ---------------------------------------------------------------------------

test('fanout: isValidClientId and getOrCreateClientId stability across reloads and storage errors', () => {
  assert.equal(isValidClientId('0123456789abcdef'), true);
  assert.equal(isValidClientId('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidClientId('a1b2c3d4e5f6071899aa'), true);
  assert.equal(isValidClientId('0123456789abcde'), false);                    // 15 chars (< 16)
  assert.equal(isValidClientId('0123456789abcdef0123456789abcdef0'), false);  // 33 chars (> 32)
  assert.equal(isValidClientId('0123456789ABCDEF'), false);                   // uppercase
  assert.equal(isValidClientId('0123456789abcdeg'), false);                   // non-hex
  assert.equal(isValidClientId(''), false);
  assert.equal(isValidClientId(null as any), false);

  const makeMockStorage = (initial: Record<string, string> = {}): SimpleStorage & { data: Map<string, string> } => {
    const data = new Map(Object.entries(initial));
    return {
      data,
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => { data.set(k, v); },
    };
  };

  // Stable across reloads in the same tab storage
  const tabA = makeMockStorage();
  const cid1 = getOrCreateClientId(tabA);
  assert.equal(isValidClientId(cid1), true);
  assert.equal(tabA.data.get(CLIENT_ID_STORAGE_KEY), cid1);
  assert.equal(getOrCreateClientId(tabA), cid1);

  // Distinct in a separate browser window/tab storage
  const tabB = makeMockStorage();
  const cid2 = getOrCreateClientId(tabB);
  assert.equal(isValidClientId(cid2), true);
  assert.notEqual(cid2, cid1);

  // Invalid stored value is regenerated and overwritten
  const corrupt = makeMockStorage({ [CLIENT_ID_STORAGE_KEY]: 'NOT-VALID' });
  const cid3 = getOrCreateClientId(corrupt);
  assert.equal(isValidClientId(cid3), true);
  assert.equal(corrupt.data.get(CLIENT_ID_STORAGE_KEY), cid3);

  // Sandboxed / throwing sessionStorage falls back gracefully without throwing
  const throwingStorage: SimpleStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  const cid4 = getOrCreateClientId(throwingStorage);
  assert.equal(isValidClientId(cid4), true);

  // Null storage works gracefully
  assert.equal(isValidClientId(getOrCreateClientId(null)), true);
});

// ---------------------------------------------------------------------------
// 3. Session v1.2 Handshake & 4004 max_clients Fatal Handling
// ---------------------------------------------------------------------------

test('session v1.2: client_hello carries clientId/mode/pinWinId and 4004 is fatal (no reconnect loop)', () => {
  assert.equal(WS_CLOSE_MAX_CLIENTS, 4004);
  const s = createSession();
  const baseCaps = { profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60 };

  // Window mode with pinWinId > 0
  const helloWin = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', {
    ...baseCaps, vw: 1280, vh: 800, dpr: 1.5,
    clientId: 'a1b2c3d4e5f60718', mode: 'window', pinWinId: 3,
  }, 1000);
  assert.equal(helloWin.clientId, 'a1b2c3d4e5f60718');
  assert.equal(helloWin.mode, 'window');
  assert.equal(helloWin.pinWinId, 3);
  assert.ok(validateControlMessage(helloWin));

  // pinWinId = 0 or omitted is not emitted on the wire
  const helloWs = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', {
    ...baseCaps, clientId: 'a1b2c3d4e5f60718', mode: 'workspace', pinWinId: 0,
  }, 1000);
  assert.equal(helloWs.clientId, 'a1b2c3d4e5f60718');
  assert.equal(helloWs.mode, 'workspace');
  assert.equal('pinWinId' in helloWs, false);
  assert.ok(validateControlMessage(helloWs));

  // server_hello advertises fanout
  sessionOnControl(s, {
    t: 'server_hello', v: 1, profile: 'atlas-hevc', emitter: 'oronix',
    features: ['ime', 'viewport', 'active-set', 'launcher', 'fanout'],
  }, 1050);
  assert.equal(s._state, 'connected');
  assert.equal(sessionHasFeature(s, 'fanout'), true);

  // error(4004, max_clients) marks fatal error immediately
  const ctrl = sessionOnControl(s, { t: 'error', code: 4004, msg: 'max_clients' }, 1100);
  assert.equal(ctrl.fatal, true);
  assert.equal(s._state, 'error');
  assert.equal(s._closeCode, 4004);
  assert.equal(s._err, '4004 max_clients');

  // WS close 4004 stays fatal error and clears features
  sessionOnClose(s, 4004, 'max_clients');
  assert.equal(s._state, 'error');
  assert.equal(s._closeCode, 4004);
  assert.equal(sessionHasFeature(s, 'fanout'), false);

  // Retry resets session state cleanly
  sessionBeginConnect(s);
  assert.equal(s._state, 'connecting');
  assert.equal(s._closeCode, 0);
  assert.equal(s._err, '');
});

// ---------------------------------------------------------------------------
// 4. win=auto Auto-Claim & Pick / Launch Panel State Machine
// ---------------------------------------------------------------------------

test('fanout: win=auto picks first unclaimed window, enters pick when all claimed/empty, and auto-claims newly added window', () => {
  // Case A: picks first tile where claimed !== true (skips claimed: true)
  const lay1 = createLayoutState();
  const f1 = createFanoutState('auto');
  assert.equal(f1.mode, 'window');
  assert.equal(f1.status, 'loading');
  assert.equal(getFanoutPinHint(f1), undefined);
  assert.deepEqual(getFanoutVisibleWinIds(f1), []);

  const msg1 = makeLayout(1, [
    makeTile(1, { claimed: true, title: 'Zed' }),
    makeTile(2, { claimed: false, title: 'Foot' }),
    makeTile(3, { title: 'Firefox' }), // omitted claimed -> false
  ]);
  const added1 = commitLayout(lay1, msg1, VP);
  assert.equal(lay1._wins.get(1)?.claimed, true);
  assert.equal(lay1._wins.get(2)?.claimed, false);
  assert.equal(lay1._wins.get(3)?.claimed, false);

  const res1 = fanoutOnLayout(f1, lay1, msg1, added1);
  assert.equal(res1.claimWinId, 2);
  assert.equal(res1.activeWinId, 2);
  assert.equal(res1.focusWinId, 2);
  assert.equal(res1.viewportChanged, true);
  assert.equal(f1.status, 'active');
  assert.equal(f1.pinnedWinId, 2);
  assert.deepEqual(getFanoutVisibleWinIds(f1), [2]);
  assert.equal(getFanoutPinHint(f1), 2);

  // Case B: all windows already claimed -> enters 'pick' state
  const lay2 = createLayoutState();
  const f2 = createFanoutState('auto');
  const msgAllClaimed = makeLayout(1, [
    makeTile(1, { claimed: true }),
    makeTile(2, { claimed: true }),
  ]);
  const resAll = fanoutOnLayout(f2, lay2, msgAllClaimed, commitLayout(lay2, msgAllClaimed, VP));
  assert.equal(f2.status, 'pick');
  assert.equal(resAll.claimWinId, null);
  assert.equal(resAll.activeWinId, null);
  assert.deepEqual(getFanoutVisibleWinIds(f2), []);

  // Newly added window that is ALREADY claimed by another client is NOT stolen
  const msgAddedClaimed = makeLayout(2, [
    makeTile(1, { claimed: true }),
    makeTile(2, { claimed: true }),
    makeTile(3, { claimed: true }),
  ]);
  const resStolen = fanoutOnLayout(f2, lay2, msgAddedClaimed, commitLayout(lay2, msgAddedClaimed, VP));
  assert.equal(f2.status, 'pick');
  assert.equal(resStolen.claimWinId, null);

  // Newly added unclaimed window (e.g., user launched app from Pick panel) IS automatically claimed!
  const msgAddedFree = makeLayout(3, [
    makeTile(1, { claimed: true }),
    makeTile(2, { claimed: true }),
    makeTile(3, { claimed: true }),
    makeTile(4, { claimed: false, title: 'Alacritty' }),
  ]);
  const resAuto = fanoutOnLayout(f2, lay2, msgAddedFree, commitLayout(lay2, msgAddedFree, VP));
  assert.equal(f2.status, 'active');
  assert.equal(f2.pinnedWinId, 4);
  assert.equal(resAuto.claimWinId, 4);
  assert.equal(resAuto.activeWinId, 4);
  assert.equal(resAuto.focusWinId, 4);
  assert.equal(resAuto.viewportChanged, true);

  // Case C: 0 windows on initial load -> enters 'pick', then auto-claims first launched window
  const lay3 = createLayoutState();
  const f3 = createFanoutState('auto');
  const msgEmpty = makeLayout(1, [], false);
  const resEmpty = fanoutOnLayout(f3, lay3, msgEmpty, commitLayout(lay3, msgEmpty, VP));
  assert.equal(f3.status, 'pick');
  assert.equal(resEmpty.activeWinId, null);

  const msgFirst = makeLayout(2, [makeTile(10, { title: 'Foot' })]);
  const resFirst = fanoutOnLayout(f3, lay3, msgFirst, commitLayout(lay3, msgFirst, VP));
  assert.equal(f3.status, 'active');
  assert.equal(resFirst.claimWinId, 10);
  assert.equal(resFirst.activeWinId, 10);
});

// ---------------------------------------------------------------------------
// 5. parentWinId Modal Child Stack Routing & Cycle Protection
// ---------------------------------------------------------------------------

test('fanout: isDescendantOf walks ancestor chains up to depth 16 with cycle protection', () => {
  const wins = new Map<number, { parentWinId: number }>([
    [1, { parentWinId: 0 }],
    [2, { parentWinId: 1 }],
    [3, { parentWinId: 2 }],
    // 2-cycle: 10 <-> 11
    [10, { parentWinId: 11 }],
    [11, { parentWinId: 10 }],
    // Self-loop: 12 -> 12
    [12, { parentWinId: 12 }],
    // Missing parent: 13 -> 999
    [13, { parentWinId: 999 }],
  ]);

  assert.equal(isDescendantOf(wins, 2, 1), true);
  assert.equal(isDescendantOf(wins, 3, 1), true);
  assert.equal(isDescendantOf(wins, 3, 2), true);
  assert.equal(isDescendantOf(wins, 1, 1), false);
  assert.equal(isDescendantOf(wins, 1, 2), false);
  assert.equal(isDescendantOf(wins, 10, 1), false);
  assert.equal(isDescendantOf(wins, 12, 1), false);
  assert.equal(isDescendantOf(wins, 12, 12), false);
  assert.equal(isDescendantOf(wins, 13, 1), false);

  // Depth boundary: 16 hops succeeds, 17 hops stops cleanly
  const chain = new Map<number, { parentWinId: number }>([[100, { parentWinId: 0 }]]);
  for (let i = 1; i <= 17; i++) chain.set(100 + i, { parentWinId: 100 + i - 1 });
  assert.equal(isDescendantOf(chain, 116, 100), true);
  assert.equal(isDescendantOf(chain, 117, 100), false);
});

test('fanout: parentWinId modal child stack routes child & grandchild dialogs, ignores unrelated windows, pops back, and handles parent close', () => {
  const lay = createLayoutState();
  const f = createFanoutState(1);
  assert.equal(f.mode, 'window');
  assert.equal(f.pinnedWinId, 1);
  assert.deepEqual(getFanoutVisibleWinIds(f), [1]); // initial pin hint before first layout

  // Initial layout with pinned window 1 (Zed)
  const m1 = makeLayout(1, [makeTile(1, { title: 'Zed' })]);
  const r1 = fanoutOnLayout(f, lay, m1, commitLayout(lay, m1, VP));
  assert.equal(f.status, 'active');
  assert.equal(r1.activeWinId, 1);
  assert.equal(r1.focusWinId, 1);
  assert.equal(r1.modalParentTitle, null);

  // Unrelated window 99 opens (parentWinId = 0) -> must NOT hijack pinned window 1
  const m2 = makeLayout(2, [makeTile(1, { title: 'Zed' }), makeTile(99, { title: 'Foot', parentWinId: 0 })]);
  const r2 = fanoutOnLayout(f, lay, m2, commitLayout(lay, m2, VP));
  assert.equal(r2.activeWinId, 1);
  assert.equal(r2.focusWinId, null);
  assert.equal(r2.viewportChanged, false);
  assert.deepEqual(f.modalStack, []);

  // Direct modal child 2 opens (e.g. zenity Save dialog with parentWinId = 1)
  const m3 = makeLayout(3, [
    makeTile(1, { title: 'Zed' }),
    makeTile(99, { title: 'Foot' }),
    makeTile(2, { title: 'Save File', appId: 'zenity', parentWinId: 1 }),
  ]);
  const r3 = fanoutOnLayout(f, lay, m3, commitLayout(lay, m3, VP));
  assert.deepEqual(f.modalStack, [2]);
  assert.equal(r3.activeWinId, 2);
  assert.equal(r3.focusWinId, 2);
  assert.equal(r3.viewportChanged, true);
  assert.equal(r3.modalParentTitle, 'Zed');
  assert.deepEqual(getFanoutVisibleWinIds(f), [2]);
  assert.equal(getModalParentTitle(f, lay._wins), 'Zed');

  // Grandchild modal 3 opens (e.g. "Overwrite file?" with parentWinId = 2)
  const m4 = makeLayout(4, [
    makeTile(1, { title: 'Zed' }),
    makeTile(99, { title: 'Foot' }),
    makeTile(2, { title: 'Save File', parentWinId: 1 }),
    makeTile(3, { title: 'Confirm Overwrite', parentWinId: 2 }),
  ]);
  const r4 = fanoutOnLayout(f, lay, m4, commitLayout(lay, m4, VP));
  assert.deepEqual(f.modalStack, [2, 3]);
  assert.equal(r4.activeWinId, 3);
  assert.equal(r4.focusWinId, 3);
  assert.equal(r4.viewportChanged, true);
  assert.equal(r4.modalParentTitle, 'Zed');

  // Grandchild 3 closes -> pops back to child 2
  const m5 = makeLayout(5, [
    makeTile(1, { title: 'Zed' }),
    makeTile(99, { title: 'Foot' }),
    makeTile(2, { title: 'Save File', parentWinId: 1 }),
  ]);
  const r5 = fanoutOnLayout(f, lay, m5, commitLayout(lay, m5, VP));
  assert.deepEqual(f.modalStack, [2]);
  assert.equal(r5.activeWinId, 2);
  assert.equal(r5.focusWinId, 2);
  assert.equal(r5.viewportChanged, true);
  assert.equal(r5.modalParentTitle, 'Zed');

  // Child 2 closes -> pops back seamlessly to pinned parent 1
  const m6 = makeLayout(6, [
    makeTile(1, { title: 'Zed' }),
    makeTile(99, { title: 'Foot' }),
  ]);
  const r6 = fanoutOnLayout(f, lay, m6, commitLayout(lay, m6, VP));
  assert.deepEqual(f.modalStack, []);
  assert.equal(r6.activeWinId, 1);
  assert.equal(r6.focusWinId, 1);
  assert.equal(r6.viewportChanged, true);
  assert.equal(r6.modalParentTitle, null);

  // Pinned parent 1 closes -> transitions cleanly to 'closed' state (never stuck black)
  const m7 = makeLayout(7, [makeTile(99, { title: 'Foot' })]);
  const r7 = fanoutOnLayout(f, lay, m7, commitLayout(lay, m7, VP));
  assert.equal(f.status, 'closed');
  assert.deepEqual(f.modalStack, []);
  assert.equal(r7.activeWinId, null);
  assert.equal(r7.viewportChanged, true);
  assert.deepEqual(getFanoutVisibleWinIds(f), []);

  // Subsequent unrelated layout while 'closed' stays 'closed'
  const m8 = makeLayout(8, [makeTile(99, { title: 'Foot' }), makeTile(100, { title: 'Other' })]);
  const r8 = fanoutOnLayout(f, lay, m8, commitLayout(lay, m8, VP));
  assert.equal(f.status, 'closed');
  assert.equal(r8.activeWinId, null);

  // Explicit Launch App from 'closed' state claims newly launched unclaimed window
  fanoutMarkAwaitLaunch(f, true);
  const m9 = makeLayout(9, [
    makeTile(99, { title: 'Foot' }),
    makeTile(100, { title: 'Other' }),
    makeTile(101, { title: 'New Terminal', claimed: false }),
  ]);
  const r9 = fanoutOnLayout(f, lay, m9, commitLayout(lay, m9, VP));
  assert.equal(f.status, 'active');
  assert.equal(f.pinnedWinId, 101);
  assert.equal(r9.claimWinId, 101);
  assert.equal(r9.activeWinId, 101);

  // Manual Switch / Pin / Disconnect / Workspace transitions
  const rPin = fanoutPinWindow(f, 99, lay);
  assert.equal(f.pinnedWinId, 99);
  assert.equal(rPin.activeWinId, 99);
  assert.equal(rPin.focusWinId, 99);

  fanoutOnDisconnect(f);
  assert.equal(f.mode, 'window');
  assert.equal(f.pinnedWinId, 99); // preserved across reconnect
  assert.equal(f.status, 'loading');
  assert.equal(getFanoutPinHint(f), 99);

  const rAuto = fanoutSetAuto(f, lay);
  assert.equal(f.status, 'active');
  assert.equal(rAuto.claimWinId, 99);

  fanoutSetWorkspace(f);
  assert.equal(f.mode, 'workspace');
  assert.equal(f.status, 'workspace');
  assert.equal(f.pinnedWinId, null);
  assert.equal(getFanoutActiveWinId(f), null);
});

// ---------------------------------------------------------------------------
// 6. Evicted 4/4 Slot Detection (streamId === 0 || w < 1 || h < 1)
// ---------------------------------------------------------------------------

test('fanout: detects evicted streamId===0 slot while preserving window metadata, and clears on resume', () => {
  assert.equal(isTileEvicted(makeTile(1, { streamId: 0 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 0, h: 480 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 640, h: 0 })), true);
  assert.equal(isTileEvicted(makeTile(1, { streamId: 1, w: 640, h: 480 })), false);
  assert.equal(isTileEvicted(null), false);

  const lay = createLayoutState();
  const f = createFanoutState(5);

  // Active and streaming
  const m1 = makeLayout(1, [makeTile(5, { streamId: 1, w: 1248, h: 688, lw: 1248, lh: 688, title: 'Blender' })]);
  const r1 = fanoutOnLayout(f, lay, m1, commitLayout(lay, m1, VP));
  assert.equal(r1.activeWinId, 5);
  assert.equal(r1.evicted, false);
  assert.equal(f.evicted, false);

  // Evicted out of 4/4 MRU union -> streamId=0, w=0, h=0, metadata preserved
  const m2 = makeLayout(2, [makeTile(5, { streamId: 0, w: 0, h: 0, lw: 1248, lh: 688, title: 'Blender' })], false);
  const r2 = fanoutOnLayout(f, lay, m2, commitLayout(lay, m2, VP));
  assert.equal(f.status, 'active');
  assert.equal(r2.activeWinId, 5);
  assert.equal(r2.evicted, true);
  assert.equal(f.evicted, true);
  assert.equal(lay._wins.get(5)?.title, 'Blender');
  assert.equal(lay._wins.get(5)?.lw, 1248);
  assert.equal(lay._wins.get(5)?.lh, 688);

  // User clicks resume -> server promotes window 5 back into V with streamId=1
  const m3 = makeLayout(3, [makeTile(5, { streamId: 1, w: 1248, h: 688, lw: 1248, lh: 688, title: 'Blender' })]);
  const r3 = fanoutOnLayout(f, lay, m3, commitLayout(lay, m3, VP));
  assert.equal(r3.activeWinId, 5);
  assert.equal(r3.evicted, false);
  assert.equal(f.evicted, false);
});

// ---------------------------------------------------------------------------
// 7. v1.2 Control Message Validation (proto.ts)
// ---------------------------------------------------------------------------

test('proto v1.2: validateControlMessage accepts fanout fields and rejects malformed values', () => {
  const valid = [
    {
      t: 'client_hello', v: 1, auth: '0123456789abcdef0123456789abcdef',
      profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      vw: 1280, vh: 800, dpr: 1.5,
      clientId: 'a1b2c3d4e5f60718', mode: 'window', pinWinId: 3,
    },
    {
      t: 'client_hello', v: 1, auth: '0123456789abcdef0123456789abcdef',
      profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      clientId: '', mode: 'workspace', pinWinId: 0,
    },
    {
      t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
      features: ['ime', 'viewport', 'active-set', 'launcher', 'fanout'],
    },
    { t: 'error', code: 4004, msg: 'max_clients' },
    { t: 'viewport', w: 1280, h: 800, dpr: 1.5, cols: 1, visible: [3], mode: 'window' },
    { t: 'viewport', w: 1440, h: 900, dpr: 2.0, cols: 2, visible: [1, 2], mode: 'workspace' },
    { t: 'viewport', w: 1440, h: 900, dpr: 2.0, cols: 1, visible: [] },
    makeLayout(1, [
      makeTile(1, { claimed: true }),
      makeTile(2, { claimed: false }),
      makeTile(3), // omitted claimed
    ]),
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
  assert.equal(validateControlMessage({ ...baseHello, clientId: 12345 }), null);
  assert.equal(validateControlMessage({ ...baseHello, clientId: null }), null);
  assert.equal(validateControlMessage({ ...baseHello, mode: 'tab' }), null);
  assert.equal(validateControlMessage({ ...baseHello, mode: 1 }), null);
  assert.equal(validateControlMessage({ ...baseHello, pinWinId: -1 }), null);
  assert.equal(validateControlMessage({ ...baseHello, pinWinId: '3' }), null);
  assert.equal(validateControlMessage({ ...baseHello, pinWinId: Number.NaN }), null);
  assert.equal(validateControlMessage({ ...baseHello, pinWinId: Number.POSITIVE_INFINITY }), null);

  assert.equal(validateControlMessage({ t: 'viewport', w: 1280, h: 800, dpr: 1, cols: 1, visible: [1], mode: 'floating' }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: 1280, h: 800, dpr: 1, cols: 1, visible: [1], mode: null }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: 1280, h: 800, dpr: 1, cols: 1, visible: [1], mode: 2 }), null);

  assert.equal(validateControlMessage({
    t: 'layout', epoch: 2, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, { streamId: 0 }), claimed: 'true' }],
  }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 2, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, { streamId: 0 }), claimed: 1 }],
  }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 2, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, { streamId: 0 }), claimed: null }],
  }), null);
});

// ---------------------------------------------------------------------------
// 8. DOM Input Window-Mode Behavior & v1.2 Wiring Smoke Checks
// ---------------------------------------------------------------------------

test('dom_input: window mode disables Alt+[/] and Alt+Wheel Niri navigation while passing input to active window', async () => {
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
    const dom = await import('../platform/dom_input.ts?fanout=1');
    const sent: any[] = [];
    const lay = createLayoutState();
    commitLayout(lay, makeLayout(1, [makeTile(7, { focused: true })]), VP);

    const wsEl = new FakeEl('div');
    const col = new FakeEl('div') as any; col._id = 7;
    const cv = new FakeEl('canvas');
    col.append(cv); wsEl.append(col);

    let winMode = true;
    const navCalls: number[] = [];
    const scrollCalls: number[] = [];
    dom.initInput(
      (m) => sent.push(m),
      lay,
      () => {},
      () => false,
      (d) => { if (winMode) return false; navCalls.push(d); },
      (d) => { if (winMode) return false; scrollCalls.push(d); },
      wsEl as any,
      new FakeEl('textarea') as any,
      new FakeEl('div') as any,
    );

    // In window mode: Alt+[ does NOT trigger Niri nav and passes key to active window 7
    fakeWin.dispatchEvent({
      type: 'keydown', code: 'BracketLeft', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 10, preventDefault() {}, getModifierState: () => false,
    });
    fakeWin.dispatchEvent({
      type: 'keyup', code: 'BracketLeft', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 20, preventDefault() {}, getModifierState: () => false,
    });
    assert.deepEqual(navCalls, []);
    assert.equal(sent.filter((m) => m.t === 'key' && m.winId === 7 && m.code === 26).length, 2);

    // In window mode: Alt+Wheel does NOT trigger Niri scroll and passes wheel to active window 7
    sent.length = 0;
    wsEl.dispatchEvent({
      type: 'wheel', target: cv, altKey: true, deltaX: 0, deltaY: 120, deltaMode: 0,
      clientX: 320, clientY: 240, timeStamp: 30, preventDefault() {},
    });
    assert.deepEqual(scrollCalls, []);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].t, 'wheel');
    assert.equal(sent[0].winId, 7);

    // In workspace mode: Alt+[ and Alt+Wheel DO trigger Niri navigation and are swallowed
    winMode = false;
    sent.length = 0;
    fakeWin.dispatchEvent({
      type: 'keydown', code: 'BracketRight', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 40, preventDefault() {}, getModifierState: () => false,
    });
    wsEl.dispatchEvent({
      type: 'wheel', target: cv, altKey: true, deltaX: 0, deltaY: 120, deltaMode: 0,
      clientX: 320, clientY: 240, timeStamp: 50, preventDefault() {},
    });
    assert.deepEqual(navCalls, [1]);
    assert.deepEqual(scrollCalls, [1]);
    assert.equal(sent.length, 0);
  } finally {
    Object.assign(g, orig);
  }
});

test('v1.2 wiring: build.sh, package.json, spec, template.html, and main.ts invariants', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.2.0');
  assert.match(pkg.scripts.test, /test\/fanout\.test\.ts/);

  const buildSh = fs.readFileSync(new URL('../build.sh', import.meta.url), 'utf8');
  assert.equal(buildSh.includes('MAX_RAW_BYTES'), false, 'hard raw size cap must be removed');
  assert.equal(buildSh.includes('MAX_GZIP_BYTES'), false, 'hard gzip size cap must be removed');
  assert.match(buildSh, /Built \$OUT: \$\{RAW_BYTES\} bytes raw \(\$\{GZIP_BYTES\} bytes gzip\)/);

  const spec = fs.readFileSync(new URL('../../spec/aquicast-v1.md', import.meta.url), 'utf8');
  assert.match(spec, /### 5\.7 Multi-Window Fan-Out/);
  assert.match(spec, /4004/);
  assert.match(spec, /3840×2160@30fps/);
  assert.match(spec, /parentWinId/);

  const html = fs.readFileSync(new URL('../template.html', import.meta.url), 'utf8');
  assert.match(html, /<button id=ev hidden>Slot limit \(4\/4\) · Click to resume<\/button>/);
  assert.match(html, /<div id=sw hidden><\/div>/);
  assert.match(html, /<div id=lim hidden><\/div>/);
  assert.match(html, /<div id=wt hidden>/);

  const mainSrc = fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
  assert.match(mainSrc, /Session limit reached \(4\/4\)/);
  assert.match(mainSrc, /Close another Aquicast browser window, then click Retry\./);
  assert.match(mainSrc, /Dialog for \$\{mp\}/);
  assert.match(mainSrc, /Window closed/);
  assert.match(mainSrc, /Copy Auto-Window URL/);
  assert.match(mainSrc, /popup,width=1280,height=800/);
  assert.match(mainSrc, /WS_CLOSE_MAX_CLIENTS/);
});
