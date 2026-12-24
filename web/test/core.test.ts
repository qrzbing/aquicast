import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeVideoHeader, decodeVideoPacket, encodeVideoHeader, isAllowedCastWsOrigin,
  parseControlMessage, parseServerMessage, parseTokenFragment, uvInset, validateControlMessage,
  type LayoutMsg, type LayoutTile,
} from '../core/proto.ts';
import {
  applyLayout, applyWinMeta, clampScroll, createLayoutState, focusWindow,
  getEffectiveCols, getExactEpoch, getFocusedWinId, getLatestLayout, getOrderedWindows,
  getVisibleWinIds, lookupLayoutEpoch, recordFramePts, resetLayout, resolveEpoch,
  resolveLayoutForFrame, scrollColumns, scrollToWindow, setColumnMode,
} from '../core/layout.ts';
import {
  BTN_EXTRA, BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, BTN_SIDE, LOCK_CAPS, LOCK_NUM,
  MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_SUPER, buildModMasks, codeToEvdev,
  computeContainRect, mapPointerButton, normalizeWheel,
} from '../core/input_map.ts';
import {
  createSession, sessionBeginConnect, sessionGetStats, sessionHasFeature, sessionOnClose,
  sessionOnControl, sessionOnOpen, sessionRecordFrame, sessionReportQueue,
  sessionRequestKeyframe, sessionTick,
} from '../core/session.ts';
import {
  buildFmp4InitSegment, buildFmp4MediaSegment, extractSpsPps, MseDecoderPool, splitAnnexBNals,
} from '../platform/decoder_mse.ts';

const vectors = JSON.parse(
  fs.readFileSync(new URL('../../spec/vectors/vectors.json', import.meta.url), 'utf8'),
);

const toHex = (u: Uint8Array) => Buffer.from(u).toString('hex');
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

const makeTile = (winId: number, streamId = 1, focused = false, ptrLocked?: boolean): LayoutTile => ({
  winId, streamId,
  x: streamId ? 0 : 0, y: streamId ? 0 : 0, w: streamId ? 640 : 0, h: streamId ? 480 : 0,
  lw: 640, lh: 480, scale: 1,
  title: `win-${winId}`, appId: `app-${winId}`, parentWinId: 0, focused, imeActive: false,
  ...(ptrLocked !== undefined ? { ptrLocked } : {}),
});

const makeLayout = (
  epoch: number,
  tiles: LayoutTile[],
  streams = [{ id: 1, codec: 'avc1.640033', w: 2560, h: 1440, fps: 60 }],
): LayoutMsg => ({
  t: 'layout', epoch, gutter: 64, streams, tiles,
});

// ---------------------------------------------------------------------------
// 1. Golden Vectors Parity (spec/vectors/vectors.json) & v1.1 Protocol Codec
// ---------------------------------------------------------------------------

test('vectors: binaryHeaders 24B big-endian encode & decode parity', () => {
  assert.equal(vectors.binaryHeaders.length, 3);
  for (const v of vectors.binaryHeaders) {
    const hdr = {
      type: v.type, flags: v.flags, streamId: v.streamId, seq: v.seq,
      layoutEpoch: v.layoutEpoch, encLatUs: v.encLatUs, ptsUs: v.ptsUs,
    };
    const encoded = encodeVideoHeader(hdr);
    assert.equal(encoded.byteLength, 24, v.name);
    assert.equal(toHex(encoded), v.hex, `encode mismatch for ${v.name}`);

    const decoded = decodeVideoHeader(fromHex(v.hex));
    assert.deepEqual(decoded, hdr, `decode mismatch for ${v.name}`);

    // Verify packet slicing with non-zero byteOffset and payload preservation
    const raw = new Uint8Array(4 + 24 + 5);
    raw.set(encoded, 4);
    raw.set([0, 0, 0, 1, 0x67], 28);
    const pkt = decodeVideoPacket(raw.subarray(4));
    assert.ok(pkt);
    assert.deepEqual(pkt.header, hdr);
    assert.deepEqual([...pkt.payload], [0, 0, 0, 1, 0x67]);
  }

  // Rejection cases
  assert.equal(decodeVideoPacket(new Uint8Array(23)), null);
  const badType = encodeVideoHeader({ type: 0, flags: 0, streamId: 1, seq: 0, layoutEpoch: 0, encLatUs: 0, ptsUs: 0 });
  assert.equal(decodeVideoHeader(badType), null);
  badType[0] = 4;
  assert.equal(decodeVideoHeader(badType), null);
  const badStream = encodeVideoHeader({ type: 2, flags: 0, streamId: 0, seq: 1, layoutEpoch: 1, encLatUs: 0, ptsUs: 1 });
  assert.equal(decodeVideoHeader(badStream), null);
});

test('vectors: uvInset exact half-pixel formula parity', () => {
  assert.equal(vectors.uvInset.length, 3);
  for (const v of vectors.uvInset) {
    const got = uvInset(v.texW, v.texH, v.x, v.y, v.w, v.h);
    for (const k of ['u0', 'v0', 'u1', 'v1'] as const) {
      assert.ok(Math.abs(got[k] - v[k]) <= Number.EPSILON, `${v.name}.${k}: got=${got[k]} expected=${v[k]}`);
    }
  }
});

test('vectors: originChecks CSWSH origin validation parity + edge cases', () => {
  assert.equal(vectors.originChecks.length, 10);
  for (const v of vectors.originChecks) {
    assert.equal(
      isAllowedCastWsOrigin(v.origin, v.host, v.allowProxy),
      v.allowed,
      `origin=${String(v.origin)} host=${v.host} proxy=${v.allowProxy}`,
    );
  }
  assert.equal(isAllowedCastWsOrigin(['http://127.0.0.1:18765', 'http://127.0.0.1:18765'], '127.0.0.1:18765'), false);
  assert.equal(isAllowedCastWsOrigin([], '127.0.0.1:18765'), true);
  assert.equal(isAllowedCastWsOrigin('https://127.0.0.1:18765', '127.0.0.1:18765'), true);
  assert.equal(isAllowedCastWsOrigin('http://127.0.0.1:0', '127.0.0.1:0'), false);
  assert.equal(isAllowedCastWsOrigin('http://127.0.0.1:70000', '127.0.0.1:70000'), false);
  assert.equal(isAllowedCastWsOrigin('http://127.0.0.1:18765', '127.0.0.1:18765/ws'), false);
});

test('vectors: all 14 v1.0 controlMessages validate, forward-compat, and reject malformed', () => {
  assert.equal(vectors.controlMessages.length, 14);
  const seen = new Set<string>();
  for (const m of vectors.controlMessages) {
    seen.add(m.t);
    assert.deepEqual(validateControlMessage(m), m, `validate ${m.t}`);
    assert.deepEqual(parseControlMessage(JSON.stringify(m)), m, `parse ${m.t}`);
    assert.deepEqual(parseServerMessage(JSON.stringify(m)), m, `serverParse ${m.t}`);
    const withExtra = { ...m, _future: [1, 2, 3] };
    assert.deepEqual(validateControlMessage(withExtra), withExtra, `forward-compat ${m.t}`);
  }
  assert.equal(seen.size, 14);

  // Malformed rejections
  assert.equal(parseControlMessage('{bad json'), null);
  assert.equal(validateControlMessage(null), null);
  assert.equal(validateControlMessage({ t: 'unknown' }), null);
  assert.equal(validateControlMessage({ t: 'ping', t0: 'not-a-num' }), null);
  assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'maximize' }), null);
  assert.equal(validateControlMessage({ t: 'pointer', winId: 1, op: 'hover', ts: 1 }), null);
  assert.equal(validateControlMessage({ t: 'layout', epoch: 1, gutter: 64, streams: [{}], tiles: [] }), null);
  assert.equal(validateControlMessage({ t: 'win_meta', winId: 1, title: 42 }), null);
});

test('proto v1.1: viewport, launcher messages, client_hello vw/vh/dpr, and Mode 3 culled streamId=0 tiles', () => {
  const validV11 = [
    {
      t: 'client_hello', v: 1, auth: '0123456789abcdef0123456789abcdef',
      profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
      vw: 1440, vh: 876, dpr: 2.0,
    },
    {
      t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
      features: ['ime', 'clipboard', 'resize', 'multi-window', 'viewport', 'active-set', 'launcher'],
    },
    { t: 'viewport', w: 1440, h: 876, dpr: 2.0, cols: 1, visible: [3] },
    { t: 'viewport', w: 1440, h: 876, dpr: 1.5, cols: 2, visible: [2, 3] },
    { t: 'viewport', w: 1440, h: 876, dpr: 1.0, cols: 1, visible: [] },
    {
      t: 'layout', epoch: 5, gutter: 64,
      streams: [{ id: 1, codec: 'avc1.640033', w: 1440, h: 876, fps: 60 }],
      tiles: [
        makeTile(1, 0, false), // Mode 3 offscreen culled tile
        makeTile(2, 1, true),  // Visible active tile
      ],
    },
    { t: 'layout', epoch: 6, gutter: 64, streams: [], tiles: [] },
    { t: 'app_list_req' },
    {
      t: 'app_list', enabled: true, reason: '',
      apps: [{ instId: 'debian', instName: 'Debian', appKey: 'foot', name: 'Foot Terminal' }],
    },
    {
      t: 'app_list', enabled: true,
      apps: [{ instId: 'debian', instName: 'Debian', appKey: 'foot', name: 'Foot Terminal' }],
    },
    { t: 'app_list', enabled: false, reason: 'lan_disabled', apps: [] },
    { t: 'app_list', enabled: false, apps: [] },
    { t: 'app_launch', instId: 'debian', appKey: 'foot' },
    { t: 'app_launch_ack', instId: 'debian', appKey: 'foot', ok: true, msg: '' },
    { t: 'app_launch_ack', instId: 'debian', appKey: 'bad', ok: false, msg: 'not_allowlisted' },
  ];

  for (const m of validV11) {
    assert.deepEqual(validateControlMessage(m), m, `v1.1 validate ${m.t}`);
    assert.deepEqual(parseControlMessage(JSON.stringify(m)), m, `v1.1 parse ${m.t}`);
    assert.deepEqual(parseServerMessage(JSON.stringify(m)), m, `v1.1 serverParse ${m.t}`);
  }

  // Rejections for malformed v1.1 messages
  assert.equal(validateControlMessage({
    t: 'client_hello', v: 1, auth: 'abc', profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
    vw: '1440',
  }), null);
  assert.equal(validateControlMessage({
    t: 'client_hello', v: 1, auth: 'abc', profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60,
    dpr: 0,
  }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: 1440, h: 876, dpr: 2, cols: 3, visible: [1] }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: -1, h: 876, dpr: 2, cols: 1, visible: [] }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: 1440, h: 876, dpr: 0, cols: 1, visible: [] }), null);
  assert.equal(validateControlMessage({ t: 'viewport', w: 1440, h: 876, dpr: 2, cols: 1, visible: ['1'] }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 7, gutter: 64, streams: [], tiles: [{ ...makeTile(1, 0), streamId: -1 }],
  }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 7, gutter: 64, streams: [{ id: 0, codec: 'avc1.640033', w: 1280, h: 720, fps: 60 }], tiles: [],
  }), null);
  assert.equal(validateControlMessage({ t: 'app_list', enabled: true, reason: '', apps: [{ instId: 'a' }] }), null);
  assert.equal(validateControlMessage({ t: 'app_list', enabled: true, reason: '', apps: 'not-array' }), null);
  assert.equal(validateControlMessage({ t: 'app_list', enabled: true, reason: 123, apps: [] }), null);
  assert.equal(validateControlMessage({ t: 'app_list', enabled: false, reason: null, apps: [] }), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'app_list', enabled: true, reason: '' })), null);
  assert.equal(validateControlMessage({ t: 'app_launch', instId: 'debian' }), null);
  assert.equal(validateControlMessage({ t: 'app_launch_ack', instId: 'debian', appKey: 'foot', ok: 'yes', msg: '' }), null);
});

test('proto v1.1 pointer-lock: layout tiles[].ptrLocked, win_meta, win_ctrl ptr_lock, and locked pointer events', () => {
  const validPtrLock = [
    {
      t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
      features: ['ime', 'clipboard', 'resize', 'multi-window', 'viewport', 'active-set', 'launcher', 'pointer-lock'],
    },
    {
      t: 'layout', epoch: 10, gutter: 64,
      streams: [{ id: 1, codec: 'avc1.640033', w: 1280, h: 720, fps: 60 }],
      tiles: [
        makeTile(1, 1, true, true),
        makeTile(2, 0, false, false),
        makeTile(3, 0, false), // omitted ptrLocked (backward compat)
      ],
    },
    { t: 'win_meta', winId: 1, ptrLocked: true },
    { t: 'win_meta', winId: 1, ptrLocked: false },
    { t: 'win_meta', winId: 1, title: 'Quake', imeActive: false, ptrLocked: true },
    { t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: true },
    { t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: false },
    { t: 'pointer', winId: 1, op: 'rel', dx: 14, dy: -7, src: 'mouse', ts: 12345 },
    { t: 'pointer', winId: 1, op: 'down', btn: 272, src: 'mouse', ts: 12346 },
    { t: 'pointer', winId: 1, op: 'up', btn: 272, src: 'mouse', ts: 12347 },
    { t: 'wheel', winId: 1, x: 0, y: 0, dx: 0, dy: 15, discrete: true, ts: 12348 },
  ];

  for (const m of validPtrLock) {
    assert.deepEqual(validateControlMessage(m), m, `ptr-lock validate ${m.t}`);
    assert.deepEqual(parseControlMessage(JSON.stringify(m)), m, `ptr-lock parse ${m.t}`);
    assert.deepEqual(parseServerMessage(JSON.stringify(m)), m, `ptr-lock serverParse ${m.t}`);
  }

  // Reject non-boolean ptrLocked across layout.tiles, win_meta, and win_ctrl
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 11, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, 0), ptrLocked: 'true' }],
  }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 11, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, 0), ptrLocked: 1 }],
  }), null);
  assert.equal(validateControlMessage({
    t: 'layout', epoch: 11, gutter: 64, streams: [],
    tiles: [{ ...makeTile(1, 0), ptrLocked: null }],
  }), null);
  assert.equal(validateControlMessage({ t: 'win_meta', winId: 1, ptrLocked: 'yes' }), null);
  assert.equal(validateControlMessage({ t: 'win_meta', winId: 1, ptrLocked: 0 }), null);
  assert.equal(validateControlMessage({ t: 'win_meta', winId: 1, ptrLocked: null }), null);
  assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: 'false' }), null);
  assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: 1 }), null);
  assert.equal(validateControlMessage({ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: null }), null);
});

test('proto: parseTokenFragment parses and sanitizes #token=', () => {
  assert.equal(parseTokenFragment('#token=0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef');
  assert.equal(parseTokenFragment('#a=1&token=deadbeef&b=2'), 'deadbeef');
  assert.equal(parseTokenFragment('token=cafe1234'), 'cafe1234');
  assert.equal(parseTokenFragment(''), null);
  assert.equal(parseTokenFragment('#'), null);
  assert.equal(parseTokenFragment('#token='), null);
  assert.equal(parseTokenFragment('#token=%20%20'), null);
  assert.equal(parseTokenFragment('#token=abc%20def'), null);
  assert.equal(parseTokenFragment('#token=%E0%A4%A'), null);
});

// ---------------------------------------------------------------------------
// 2. Layout Ring Buffers & Niri Horizontal Scrolling Columns Model
// ---------------------------------------------------------------------------

test('layout: 8-epoch ring buffer and 16-entry per-stream ptsUs -> epoch lookup', () => {
  const lay = createLayoutState();
  for (let ep = 1; ep <= 10; ep++) applyLayout(lay, makeLayout(ep, [makeTile(1)]));

  assert.equal(getExactEpoch(lay, 1), null);
  assert.equal(getExactEpoch(lay, 2), null);
  assert.equal(getExactEpoch(lay, 3)?.epoch, 3);
  assert.equal(getExactEpoch(lay, 10)?.epoch, 10);
  assert.equal(resolveEpoch(lay, 1)?.epoch, 10); // fallback to latest

  for (let i = 1; i <= 20; i++) recordFramePts(lay, 1, i * 1000, i <= 10 ? i : 10);
  recordFramePts(lay, 2, 5000, 7);

  assert.equal(lookupLayoutEpoch(lay, 1, 1000), null); // evicted (1..4)
  assert.equal(lookupLayoutEpoch(lay, 1, 4000), null);
  assert.equal(lookupLayoutEpoch(lay, 1, 5000), 5);
  assert.equal(lookupLayoutEpoch(lay, 1, 20000), 10);
  assert.equal(lookupLayoutEpoch(lay, 2, 5000), 7);

  assert.equal(resolveLayoutForFrame(lay, 1, 5000)?.epoch, 5);
  assert.equal(resolveLayoutForFrame(lay, 1, 1000)?.epoch, 10); // evicted PTS -> latest
  assert.equal(resolveLayoutForFrame(lay, 1, 999999)?.epoch, 10);
});

test('layout: Niri append-right ordering, auto-focus/scroll, 1-col vs 2-col, narrow collapse, and window close', () => {
  const lay = createLayoutState();
  const wide = { w: 1440, h: 900 };
  const narrow = { w: 600, h: 900 };

  assert.deepEqual(getVisibleWinIds(lay, wide), []);
  assert.equal(getEffectiveCols(lay, wide), 1);

  // Open window 10
  const d1 = applyLayout(lay, makeLayout(1, [makeTile(10, 1, true)]), wide);
  assert.equal(d1.addedStreams.length, 1);
  assert.equal(d1.addedWindows.length, 1);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [10]);
  assert.deepEqual(getVisibleWinIds(lay, wide), [10]);
  assert.equal(getFocusedWinId(lay), 10);

  // Even when 2-col mode is requested with <= 1 window, effective cols collapses to 1
  assert.equal(setColumnMode(lay, 2, wide), 1);
  assert.equal(lay._cols, 2);
  assert.equal(getEffectiveCols(lay, wide), 1);

  // Open window 20 -> appends on right, auto-focuses 20, effective cols becomes 2!
  const d2 = applyLayout(
    lay,
    makeLayout(2, [makeTile(10, 1, true), makeTile(20, 1, false)], [{ id: 1, codec: 'hvc1.1.6.L123.B0', w: 2560, h: 1440, fps: 60 }]),
    wide,
  );
  assert.equal(d2.updatedStreams.length, 1);
  assert.equal(d2.addedWindows.length, 1);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [10, 20]);
  assert.equal(getFocusedWinId(lay), 20);
  assert.equal(getEffectiveCols(lay, wide), 2);
  assert.deepEqual(getVisibleWinIds(lay, wide), [10, 20]);

  // Narrow viewport (< 720px) collapses 2-col to effective 1-col
  assert.equal(getEffectiveCols(lay, narrow), 1);
  assert.equal(scrollToWindow(lay, 20, narrow), true);
  assert.deepEqual(getVisibleWinIds(lay, narrow), [20]);

  // Switch back to 1-col mode on wide viewport: keeps focused window 20 visible
  assert.equal(setColumnMode(lay, 1, wide), 1);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20]);
  assert.equal(lay._scrollIdx, 1);

  // Open window 30 -> appends on right (order [10, 20, 30]), auto-focuses & scrolls to 30
  applyLayout(lay, makeLayout(3, [makeTile(30, 1, false), makeTile(10, 0, false), makeTile(20, 0, false)]), wide);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [10, 20, 30]);
  assert.equal(getFocusedWinId(lay), 30);
  assert.deepEqual(getVisibleWinIds(lay, wide), [30]);
  assert.equal(lay._scrollIdx, 2);

  // scrollColumns clamping in 1-col mode
  assert.equal(scrollColumns(lay, 1, wide), false); // already at right bound
  assert.equal(scrollColumns(lay, -1, wide), true);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20]);
  assert.equal(scrollColumns(lay, -5, wide), true);
  assert.deepEqual(getVisibleWinIds(lay, wide), [10]);
  assert.equal(scrollColumns(lay, -1, wide), false); // already at left bound

  // focusWindow scrolls target into view & updates focused flags
  assert.equal(focusWindow(lay, 999, wide), false);
  assert.equal(focusWindow(lay, 30, wide), true);
  assert.equal(getFocusedWinId(lay), 30);
  assert.deepEqual(getVisibleWinIds(lay, wide), [30]);
  assert.equal(lay._wins.get(30)?.focused, true);
  assert.equal(lay._wins.get(10)?.focused, false);

  // 2-col mode with 3 windows: scrollToWindow minimal movement
  setColumnMode(lay, 2, wide);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20, 30]); // kept focused 30 visible
  assert.equal(scrollToWindow(lay, 20, wide), true);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20, 30]); // already visible -> no jump
  assert.equal(scrollToWindow(lay, 10, wide), true);
  assert.deepEqual(getVisibleWinIds(lay, wide), [10, 20]);
  assert.equal(scrollToWindow(lay, 30, wide), true);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20, 30]);

  // win_meta updates title & imeActive without bumping epoch
  const meta = applyWinMeta(lay, { t: 'win_meta', winId: 30, title: 'nvim', imeActive: true });
  assert.equal(meta?.title, 'nvim');
  assert.equal(meta?.imeActive, true);
  assert.equal(getLatestLayout(lay)?.epoch, 3);

  // Close window to the LEFT of scrollIdx (close 10 while viewing [20, 30]): scrollIdx shifts 1 -> 0 so [20, 30] stay in view!
  const d4 = applyLayout(lay, makeLayout(4, [makeTile(20, 1, false), makeTile(30, 1, true)]), wide);
  assert.deepEqual(d4.removedWindows, [10]);
  assert.deepEqual(getOrderedWindows(lay).map((w) => w.winId), [20, 30]);
  assert.equal(lay._scrollIdx, 0);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20, 30]);

  // Close focused rightmost window (30) -> clamps scrollIdx & collapses effective cols to 1
  applyLayout(lay, makeLayout(5, [makeTile(20, 1, false)]), wide);
  assert.deepEqual(getVisibleWinIds(lay, wide), [20]);
  assert.equal(getFocusedWinId(lay), 20);
  assert.equal(getEffectiveCols(lay, wide), 1);

  // Close last window -> 0 windows, empty visible list
  applyLayout(lay, makeLayout(6, [], []), wide);
  assert.deepEqual(getOrderedWindows(lay), []);
  assert.deepEqual(getVisibleWinIds(lay, wide), []);
  assert.equal(getFocusedWinId(lay), null);
});

test('layout: 6+ windows with Mode 3 culled tiles preserve metadata and navigation', () => {
  const lay = createLayoutState();
  const vp = { w: 1440, h: 876 };

  // Open 6 windows where only window 6 is streamed and 1..5 are culled (streamId: 0, w: 0, h: 0)
  const tiles = [1, 2, 3, 4, 5, 6].map((id) => makeTile(id, id === 6 ? 1 : 0, id === 6));
  applyLayout(lay, makeLayout(1, tiles), vp);

  assert.equal(getOrderedWindows(lay).length, 6);
  assert.equal(lay._wins.get(1)?.streamId, 0);
  assert.equal(lay._wins.get(1)?.lw, 640);
  assert.equal(lay._wins.get(1)?.title, 'win-1');
  assert.deepEqual(getVisibleWinIds(lay, vp), [6]);

  // Switch to 2-col mode and scroll through 6 columns
  setColumnMode(lay, 2, vp);
  assert.deepEqual(getVisibleWinIds(lay, vp), [5, 6]);
  assert.equal(scrollColumns(lay, -2, vp), true);
  assert.deepEqual(getVisibleWinIds(lay, vp), [3, 4]);

  // Close window 2 (left of scrollIdx=2) -> keeps [3, 4] in view (scrollIdx shifts 2 -> 1)
  const remaining = [1, 3, 4, 5, 6].map((id) => makeTile(id, id === 3 || id === 4 ? 1 : 0, id === 3));
  applyLayout(lay, makeLayout(2, remaining), vp);
  assert.deepEqual(getVisibleWinIds(lay, vp), [3, 4]);
  assert.equal(clampScroll(lay, vp), 1);

  // Close windows 5 & 6 while at scrollIdx=2 -> clamps cleanly
  scrollColumns(lay, 2, vp);
  assert.deepEqual(getVisibleWinIds(lay, vp), [5, 6]);
  applyLayout(lay, makeLayout(3, [1, 3, 4].map((id) => makeTile(id, id === 4 ? 1 : 0, id === 4))), vp);
  assert.deepEqual(getVisibleWinIds(lay, vp), [3, 4]);

  resetLayout(lay);
  assert.equal(getLatestLayout(lay), null);
  assert.equal(getOrderedWindows(lay).length, 0);
  assert.deepEqual(getVisibleWinIds(lay, vp), []);
  assert.equal(getFocusedWinId(lay), null);
});

test('layout: dual-column orientation threshold matches CastAtlasLogic (portrait 820x1180 -> 1-col, landscape 1200x900 -> 2-col)', () => {
  const lay = createLayoutState();
  const landscape = { w: 1200, h: 900 };
  const portraitTablet = { w: 820, h: 1180 };
  const square = { w: 1000, h: 1000 };
  const minRatioLandscape = { w: 1100, h: 1000 };
  const narrowLandscape = { w: 700, h: 500 };

  applyLayout(lay, makeLayout(1, [makeTile(10, 1, false), makeTile(20, 1, true)]), landscape);
  assert.equal(setColumnMode(lay, 2, landscape), 2);
  assert.deepEqual(getVisibleWinIds(lay, landscape), [10, 20]);

  // Portrait tablet (w >= 720, but w*10 < h*11) stays 1-col
  assert.equal(getEffectiveCols(lay, portraitTablet), 1);
  assert.equal(scrollToWindow(lay, 20, portraitTablet), true);
  assert.deepEqual(getVisibleWinIds(lay, portraitTablet), [20]);

  // Square (1.0 < 1.1) stays 1-col; exact 1.1 threshold enables 2-col; narrow (< 720) stays 1-col
  assert.equal(getEffectiveCols(lay, square), 1);
  assert.equal(getEffectiveCols(lay, minRatioLandscape), 2);
  assert.equal(getEffectiveCols(lay, narrowLandscape), 1);
  assert.equal(getEffectiveCols(lay, landscape), 2);
});

test('layout: stale in-flight layout does not hijack local focus away from focused column', () => {
  const lay = createLayoutState();
  const vp = { w: 1440, h: 900 };

  // Open 3 windows with win 10 initially focused (visible [10])
  applyLayout(lay, makeLayout(1, [makeTile(10, 1, true), makeTile(20, 0, false), makeTile(30, 0, false)]), vp);
  assert.equal(getFocusedWinId(lay), 10);
  assert.deepEqual(getVisibleWinIds(lay, vp), [10]);

  // User locally focuses column 20 (win 10 is now offscreen)
  assert.equal(focusWindow(lay, 20, vp), true);
  assert.equal(getFocusedWinId(lay), 20);
  assert.deepEqual(getVisibleWinIds(lay, vp), [20]);

  // Earlier in-flight server layout arrives with stale focused:true on offscreen win 10
  applyLayout(lay, makeLayout(2, [makeTile(10, 0, true), makeTile(20, 1, false), makeTile(30, 0, false)]), vp);
  assert.equal(getFocusedWinId(lay), 20);
  assert.equal(lay._wins.get(20)?.focused, true);
  assert.equal(lay._wins.get(10)?.focused, false);
  assert.deepEqual(getVisibleWinIds(lay, vp), [20]);

  // Newly added column 40 takes focus even while server still reports win 10 focused;
  // subsequent stale layout with win 10 focused must not pull focus away from 40
  applyLayout(lay, makeLayout(3, [makeTile(10, 0, true), makeTile(20, 0, false), makeTile(30, 0, false), makeTile(40, 1, false)]), vp);
  assert.equal(getFocusedWinId(lay), 40);
  assert.deepEqual(getVisibleWinIds(lay, vp), [40]);
  applyLayout(lay, makeLayout(4, [makeTile(10, 0, true), makeTile(20, 0, false), makeTile(30, 0, false), makeTile(40, 1, false)]), vp);
  assert.equal(getFocusedWinId(lay), 40);
  assert.equal(lay._wins.get(40)?.focused, true);
  assert.equal(lay._wins.get(10)?.focused, false);

  // When locally focused window 40 is actually closed, adopt server's focused window (10)
  applyLayout(lay, makeLayout(5, [makeTile(10, 1, true), makeTile(30, 0, false)]), vp);
  assert.equal(getFocusedWinId(lay), 10);
  assert.equal(lay._wins.get(10)?.focused, true);
  assert.equal(lay._wins.get(30)?.focused, false);

  // When focused window 10 closes and no tile has focused:true, fall back to visible window (30)
  applyLayout(lay, makeLayout(6, [makeTile(30, 1, false)]), vp);
  assert.equal(getFocusedWinId(lay), 30);
  assert.equal(lay._wins.get(30)?.focused, true);
});

test('layout: commitLayout and applyWinMeta track WindowFrame.ptrLocked without bumping epoch', () => {
  const lay = createLayoutState();
  const vp = { w: 1280, h: 720 };

  // Older emitter omitting ptrLocked defaults to false
  applyLayout(lay, makeLayout(1, [makeTile(1, 1, true)]), vp);
  assert.equal(lay._wins.get(1)?.ptrLocked, false);

  // Tile advertising ptrLocked: true sets WindowFrame.ptrLocked = true
  applyLayout(lay, makeLayout(2, [makeTile(1, 1, true, true), makeTile(2, 0, false, false)]), vp);
  assert.equal(lay._wins.get(1)?.ptrLocked, true);
  assert.equal(lay._wins.get(2)?.ptrLocked, false);

  // win_meta toggles ptrLocked true <-> false without bumping layout.epoch
  assert.equal(applyWinMeta(lay, { t: 'win_meta', winId: 1, ptrLocked: false })?.ptrLocked, false);
  assert.equal(lay._wins.get(1)?.ptrLocked, false);
  assert.equal(getLatestLayout(lay)?.epoch, 2);

  assert.equal(applyWinMeta(lay, { t: 'win_meta', winId: 1, ptrLocked: true })?.ptrLocked, true);
  assert.equal(lay._wins.get(1)?.ptrLocked, true);
  assert.equal(getLatestLayout(lay)?.epoch, 2);

  // Unrelated win_meta (title only) preserves ptrLocked
  assert.equal(applyWinMeta(lay, { t: 'win_meta', winId: 1, title: 'FPS Game' })?.ptrLocked, true);
  assert.equal(lay._wins.get(1)?.title, 'FPS Game');
  assert.equal(lay._wins.get(1)?.ptrLocked, true);
  assert.equal(getLatestLayout(lay)?.epoch, 2);

  // Subsequent layout omitting ptrLocked resets existing window ptrLocked to false
  applyLayout(lay, makeLayout(3, [makeTile(1, 1, true)]), vp);
  assert.equal(lay._wins.get(1)?.ptrLocked, false);
  assert.equal(getLatestLayout(lay)?.epoch, 3);
});

// ---------------------------------------------------------------------------
// 3. Input Mapping (evdev, XKB masks, pointer buttons, wheel, contain rect)
// ---------------------------------------------------------------------------

test('input_map: evdev keycodes, XKB masks, pointer buttons, wheel normalization', () => {
  assert.equal(codeToEvdev('Escape'), 1);
  assert.equal(codeToEvdev('Digit1'), 2);
  assert.equal(codeToEvdev('Digit0'), 11);
  assert.equal(codeToEvdev('KeyQ'), 16);
  assert.equal(codeToEvdev('KeyA'), 30);
  assert.equal(codeToEvdev('KeyZ'), 44);
  assert.equal(codeToEvdev('KeyM'), 50);
  assert.equal(codeToEvdev('BracketLeft'), 26);
  assert.equal(codeToEvdev('BracketRight'), 27);
  assert.equal(codeToEvdev('Enter'), 28);
  assert.equal(codeToEvdev('Space'), 57);
  assert.equal(codeToEvdev('F1'), 59);
  assert.equal(codeToEvdev('F10'), 68);
  assert.equal(codeToEvdev('F11'), 87);
  assert.equal(codeToEvdev('F12'), 88);
  assert.equal(codeToEvdev('F13'), 183);
  assert.equal(codeToEvdev('F24'), 194);
  assert.equal(codeToEvdev('ShiftLeft'), 42);
  assert.equal(codeToEvdev('ShiftRight'), 54);
  assert.equal(codeToEvdev('ControlLeft'), 29);
  assert.equal(codeToEvdev('ControlRight'), 97);
  assert.equal(codeToEvdev('AltLeft'), 56);
  assert.equal(codeToEvdev('AltRight'), 100);
  assert.equal(codeToEvdev('MetaLeft'), 125);
  assert.equal(codeToEvdev('MetaRight'), 126);
  assert.equal(codeToEvdev('ArrowUp'), 103);
  assert.equal(codeToEvdev('ArrowLeft'), 105);
  assert.equal(codeToEvdev('ArrowRight'), 106);
  assert.equal(codeToEvdev('ArrowDown'), 108);
  assert.equal(codeToEvdev('Numpad0'), 82);
  assert.equal(codeToEvdev('Numpad7'), 71);
  assert.equal(codeToEvdev('NumpadEnter'), 96);
  assert.equal(codeToEvdev('NonExistentKey'), 0);

  assert.deepEqual(
    buildModMasks({ shiftKey: true, ctrlKey: true, altKey: true, metaKey: true, capsLock: true, numLock: true }),
    { mods: MOD_SHIFT | MOD_CTRL | MOD_ALT | MOD_SUPER, locked: LOCK_CAPS | LOCK_NUM },
  );
  assert.deepEqual(buildModMasks({ shiftKey: true }, false, true), { mods: 1, locked: 16 });
  assert.deepEqual(buildModMasks({}), { mods: 0, locked: 0 });

  assert.equal(mapPointerButton(0), BTN_LEFT);
  assert.equal(mapPointerButton(2), BTN_RIGHT);
  assert.equal(mapPointerButton(1), BTN_MIDDLE);
  assert.equal(mapPointerButton(3), BTN_SIDE);
  assert.equal(mapPointerButton(4), BTN_EXTRA);
  assert.equal(mapPointerButton(9), 0);

  assert.deepEqual(normalizeWheel(2.5, 14, 0), { dx: 2.5, dy: 14, discrete: false });
  assert.deepEqual(normalizeWheel(0, 120, 0), { dx: 0, dy: 15, discrete: true });
  assert.deepEqual(normalizeWheel(0, -100, 0), { dx: 0, dy: -15, discrete: true });
  assert.deepEqual(normalizeWheel(0, 3, 1), { dx: 0, dy: 45, discrete: true });
  assert.deepEqual(normalizeWheel(0, -1, 2), { dx: 0, dy: -120, discrete: true });
});

test('input_map: computeContainRect aspect-ratio letterboxing & pillarboxing math', () => {
  // Exact match & HiDPI exact aspect match
  assert.deepEqual(computeContainRect(1440, 876, 1440, 876), { x: 0, y: 0, w: 1440, h: 876 });
  assert.deepEqual(computeContainRect(720, 438, 1440, 876), { x: 0, y: 0, w: 720, h: 438 });

  // Pillarbox: 16:9 box (1600x900) containing 4:3 video (800x600) -> 1200x900 centered at x=200
  assert.deepEqual(computeContainRect(1600, 900, 800, 600), { x: 200, y: 0, w: 1200, h: 900 });

  // Letterbox: portrait box (600x1000) containing 16:9 video (1600x900) -> 600x337.5 centered at y=331.25
  assert.deepEqual(computeContainRect(600, 1000, 1600, 900), { x: 0, y: 331.25, w: 600, h: 337.5 });

  // Degenerate / uninitialized dimensions
  assert.deepEqual(computeContainRect(1000, 600, 0, 0), { x: 0, y: 0, w: 1000, h: 600 });
  assert.deepEqual(computeContainRect(0, 600, 800, 600), { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(computeContainRect(800, 0, 800, 600), { x: 0, y: 0, w: 0, h: 0 });
});

// ---------------------------------------------------------------------------
// 4. Session State Machine (auth, vw/vh/dpr, features, heartbeat, throttle, stall, stats)
// ---------------------------------------------------------------------------

test('session: auth handshake with vw/vh/dpr, sessionHasFeature, ping/pong, keyframe throttle, stall, stats', () => {
  const s = createSession();
  const caps = { profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60 };

  sessionBeginConnect(s);
  assert.equal(s._state, 'connecting');
  assert.equal(sessionHasFeature(s, 'launcher'), false);

  // v1.0 style (no vw/vh/dpr) omits optional keys
  const helloV10 = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', caps, 1000);
  assert.equal(s._state, 'authenticating');
  assert.equal(helloV10.t, 'client_hello');
  assert.equal(helloV10.v, 1);
  assert.equal('vw' in helloV10, false);

  // v1.1 style via caps fields
  const helloV11a = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', { ...caps, vw: 1440, vh: 876, dpr: 2 }, 1000);
  assert.equal(helloV11a.vw, 1440);
  assert.equal(helloV11a.vh, 876);
  assert.equal(helloV11a.dpr, 2);
  assert.ok(validateControlMessage(helloV11a));

  // v1.1 style via 5th viewport arg
  const helloV11b = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', caps, 1000, { vw: 1280, vh: 720, dpr: 1.5 });
  assert.equal(helloV11b.vw, 1280);
  assert.equal(helloV11b.vh, 720);
  assert.equal(helloV11b.dpr, 1.5);
  assert.ok(validateControlMessage(helloV11b));

  // Auth timeout at 3000ms
  assert.deepEqual(sessionTick(s, 3999), {});
  const sTimeout = createSession();
  sessionOnOpen(sTimeout, 'tok', caps, 1000);
  assert.deepEqual(sessionTick(sTimeout, 4000), { timedOut: 'auth' });
  assert.equal(sTimeout._state, 'error');

  // Complete handshake with v1.1 features
  assert.deepEqual(
    sessionOnControl(s, {
      t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
      features: ['ime', 'viewport', 'active-set', 'launcher'],
    }, 1050),
    {},
  );
  assert.equal(s._state, 'connected');
  assert.equal(sessionHasFeature(s, 'ime'), true);
  assert.equal(sessionHasFeature(s, 'viewport'), true);
  assert.equal(sessionHasFeature(s, 'active-set'), true);
  assert.equal(sessionHasFeature(s, 'launcher'), true);
  assert.equal(sessionHasFeature(s, 'nonexistent'), false);

  // Bidirectional ping/pong + RTT & stats
  assert.deepEqual(sessionOnControl(s, { t: 'ping', t0: 555 }, 1100), { reply: { t: 'pong', t0: 555 } });
  const pingTick = sessionTick(s, 3050);
  assert.deepEqual(pingTick, { sendPing: { t: 'ping', t0: 3050 } });
  sessionOnControl(s, {
    t: 'pong', t0: 3050, serverUs: 999, stats: { submitted: 100, encoded: 99, dropped: 1, encLatUs: 15800 },
  }, 3075);

  // Pong timeout after 8000ms without pong
  assert.deepEqual(sessionTick(s, 11074).timedOut, undefined);
  assert.deepEqual(sessionTick(s, 11075), { timedOut: 'pong' });
  assert.equal(s._state, 'disconnected');

  // Reconnect & test keyframe throttle (>=250ms per stream)
  sessionOnOpen(s, 'tok', caps, 20000);
  sessionOnControl(s, { t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix', features: [] }, 20010);
  assert.equal(sessionHasFeature(s, 'launcher'), false);
  assert.deepEqual(sessionRequestKeyframe(s, 1, 'stall', 20100), { t: 'keyframe_req', streamId: 1, reason: 'stall' });
  assert.equal(sessionRequestKeyframe(s, 1, 'stall', 20349), null);
  assert.deepEqual(sessionRequestKeyframe(s, 2, 'stall', 20200), { t: 'keyframe_req', streamId: 2, reason: 'stall' });
  assert.deepEqual(sessionRequestKeyframe(s, 1, 'stall', 20350), { t: 'keyframe_req', streamId: 1, reason: 'stall' });

  // Stall tracking: queue > 3 for > 150ms
  assert.equal(sessionReportQueue(s, 1, 3, 21000), false);
  assert.equal(sessionReportQueue(s, 1, 4, 21000), false);
  assert.equal(sessionReportQueue(s, 1, 4, 21150), false);
  assert.equal(sessionReportQueue(s, 1, 4, 21151), true);
  // Queue dropping <= 3 resets stall timer
  assert.equal(sessionReportQueue(s, 1, 5, 22000), false);
  assert.equal(sessionReportQueue(s, 1, 2, 22100), false);
  assert.equal(sessionReportQueue(s, 1, 5, 22200), false);

  // Frame stats aggregation
  for (let i = 0; i < 30; i++) sessionRecordFrame(s, 12000, 10000, 23000 + i * 33);
  const st = sessionGetStats(s, 24000);
  assert.equal(st.framesDecoded, 30);
  assert.equal(st.encLatUs, 12000);
  assert.equal(st.rttMs, 25);
  assert.equal(st.dropped, 1);
  assert.ok(st.fps >= 28 && st.fps <= 31, `unexpected fps=${st.fps}`);
  assert.ok(st.kbps > 0);

  // Fatal close codes clear features
  sessionOnClose(s, 4001, 'invalid_auth');
  assert.equal(s._state, 'error');
  assert.equal(s._closeCode, 4001);
  assert.equal(sessionHasFeature(s, 'viewport'), false);
});

// ---------------------------------------------------------------------------
// 5. fMP4 / ISO-BMFF Muxer (MSE fallback)
// ---------------------------------------------------------------------------

interface IsoBox { type: string; size: number; body: Uint8Array; }

function parseBoxes(buf: Uint8Array): IsoBox[] {
  const out: IsoBox[] = [], dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  while (off < buf.byteLength) {
    assert.ok(off + 8 <= buf.byteLength, `truncated box header at ${off}`);
    const size = dv.getUint32(off);
    assert.ok(size >= 8 && off + size <= buf.byteLength, `invalid box size ${size} at ${off}`);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    out.push({ type, size, body: buf.subarray(off + 8, off + size) });
    off += size;
  }
  assert.equal(off, buf.byteLength, 'trailing bytes after boxes');
  return out;
}

const u32At = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o);
const u16At = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(o);
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

test('mse: splitAnnexBNals & extractSpsPps handle 3-byte and 4-byte start codes', () => {
  const sps = [0x67, 0x64, 0x00, 0x33, 0xac, 0xd9];
  const pps = [0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0];
  const aud = [0x09, 0xf0];
  const idr = [0x65, 0x88, 0x84, 0x00, 0x21];
  const stream = new Uint8Array([
    0, 0, 0, 1, ...sps,
    0, 0, 1, ...pps,
    0, 0, 1, ...aud,
    0, 0, 0, 1, ...idr,
  ]);

  const nals = splitAnnexBNals(stream);
  assert.equal(nals.length, 4);
  assert.deepEqual([...nals[0]], sps);
  assert.deepEqual([...nals[1]], pps);
  assert.deepEqual([...nals[2]], aud);
  assert.deepEqual([...nals[3]], idr);

  const extracted = extractSpsPps(nals);
  assert.deepEqual([...extracted.sps!], sps);
  assert.deepEqual([...extracted.pps!], pps);

  // Edge cases: empty, no start codes, trailing start code, missing SPS/PPS
  assert.deepEqual(splitAnnexBNals(new Uint8Array(0)), []);
  assert.deepEqual(splitAnnexBNals(new Uint8Array([1, 2, 3, 4])), []);
  assert.deepEqual(splitAnnexBNals(new Uint8Array([0, 0, 1, 0x41, 0, 0, 0, 1])).map((x) => [...x]), [[0x41]]);
  assert.deepEqual(extractSpsPps([new Uint8Array([0x41, 0x9a])]), { sps: null, pps: null });
});

test('mse: buildFmp4InitSegment emits valid ftyp/moov/avcC structure and exact box sizes', () => {
  const sps = new Uint8Array([0x67, 0x64, 0x00, 0x33, 0xac, 0xd9, 0x40]);
  const pps = new Uint8Array([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0]);
  const init = buildFmp4InitSegment(sps, pps, 1920, 1080);

  const top = parseBoxes(init);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov']);

  // ftyp: isom / iso5 / avc1
  const ftyp = top[0].body;
  assert.equal(ascii(ftyp, 0, 4), 'isom');
  assert.equal(ascii(ftyp, 8, 4), 'isom');
  assert.equal(ascii(ftyp, 12, 4), 'iso5');
  assert.equal(ascii(ftyp, 16, 4), 'avc1');

  // moov: mvhd, trak, mvex
  const moov = parseBoxes(top[1].body);
  assert.deepEqual(moov.map((b) => b.type), ['mvhd', 'trak', 'mvex']);
  assert.equal(moov[0].size, 108);
  assert.equal(u32At(moov[0].body, 12), 90000); // mvhd timescale
  assert.equal(u32At(moov[0].body, 96), 2);     // next_track_ID

  // trak: tkhd, mdia
  const trak = parseBoxes(moov[1].body);
  assert.deepEqual(trak.map((b) => b.type), ['tkhd', 'mdia']);
  assert.equal(trak[0].size, 92);
  assert.equal(u32At(trak[0].body, 0), 3);      // v0, flags=3
  assert.equal(u32At(trak[0].body, 12), 1);     // track_ID
  assert.equal(u16At(trak[0].body, 76), 1920);  // width (16.16)
  assert.equal(u16At(trak[0].body, 80), 1080);  // height (16.16)

  // mdia: mdhd, hdlr, minf
  const mdia = parseBoxes(trak[1].body);
  assert.deepEqual(mdia.map((b) => b.type), ['mdhd', 'hdlr', 'minf']);
  assert.equal(mdia[0].size, 32);
  assert.equal(u32At(mdia[0].body, 12), 90000); // mdhd timescale
  assert.equal(ascii(mdia[1].body, 8, 4), 'vide');

  // minf: vmhd, dinf, stbl
  const minf = parseBoxes(mdia[2].body);
  assert.deepEqual(minf.map((b) => b.type), ['vmhd', 'dinf', 'stbl']);
  assert.equal(u32At(minf[0].body, 0), 1);      // vmhd flags=1
  const dref = parseBoxes(minf[1].body);
  assert.deepEqual(dref.map((b) => b.type), ['dref']);
  assert.equal(u32At(dref[0].body, 4), 1);
  assert.equal(parseBoxes(dref[0].body.subarray(8))[0].type, 'url ');

  // stbl: stsd(avc1(avcC)), empty stts/stsc/stsz/stco
  const stbl = parseBoxes(minf[2].body);
  assert.deepEqual(stbl.map((b) => b.type), ['stsd', 'stts', 'stsc', 'stsz', 'stco']);
  assert.equal(u32At(stbl[0].body, 4), 1);
  const avc1 = parseBoxes(stbl[0].body.subarray(8));
  assert.deepEqual(avc1.map((b) => b.type), ['avc1']);
  assert.equal(u16At(avc1[0].body, 24), 1920);
  assert.equal(u16At(avc1[0].body, 26), 1080);

  const avcC = parseBoxes(avc1[0].body.subarray(78));
  assert.deepEqual(avcC.map((b) => b.type), ['avcC']);
  const c = avcC[0].body;
  assert.equal(c[0], 1);           // configurationVersion
  assert.equal(c[1], 0x64);        // profile
  assert.equal(c[2], 0x00);        // compat
  assert.equal(c[3], 0x33);        // level
  assert.equal(c[4], 0xff);        // 4-byte length prefix
  assert.equal(c[5], 0xe1);        // 1 SPS
  assert.equal(u16At(c, 6), sps.length);
  assert.deepEqual([...c.subarray(8, 8 + sps.length)], [...sps]);
  const pOff = 8 + sps.length;
  assert.equal(c[pOff], 1);        // 1 PPS
  assert.equal(u16At(c, pOff + 1), pps.length);
  assert.deepEqual([...c.subarray(pOff + 3, pOff + 3 + pps.length)], [...pps]);

  // mvex -> trex
  const mvex = parseBoxes(moov[2].body);
  assert.deepEqual(mvex.map((b) => b.type), ['trex']);
  assert.equal(u32At(mvex[0].body, 4), 1);
  assert.equal(u32At(mvex[0].body, 8), 1);
});

test('mse: buildFmp4MediaSegment emits valid moof/tfdt/trun/mdat and key vs delta flags', () => {
  const sps = new Uint8Array([0x67, 0x64, 0x00, 0x33]);
  const pps = new Uint8Array([0x68, 0xeb, 0xe3]);
  const aud = new Uint8Array([0x09, 0xf0]);
  const idr = new Uint8Array([0x65, 0x88, 0x84, 0x21, 0xaa]);
  const slice = new Uint8Array([0x41, 0x9a, 0x01]);

  // Empty when only SPS/PPS/AUD
  assert.equal(buildFmp4MediaSegment(1, 0, 1500, [sps, pps, aud], true).byteLength, 0);

  // Keyframe with >32-bit decodeTimeTicks to verify tfdt v1 64-bit encoding
  const bigTick = 0x1_0000_05dc; // 4294968796 (> 2^32)
  const keySeg = buildFmp4MediaSegment(7, bigTick, 1500, [sps, pps, aud, idr], true);
  const keyTop = parseBoxes(keySeg);
  assert.deepEqual(keyTop.map((b) => b.type), ['moof', 'mdat']);
  assert.equal(keyTop[0].size, 100);

  const moof = parseBoxes(keyTop[0].body);
  assert.deepEqual(moof.map((b) => b.type), ['mfhd', 'traf']);
  assert.equal(u32At(moof[0].body, 4), 7); // sequence_number

  const traf = parseBoxes(moof[1].body);
  assert.deepEqual(traf.map((b) => b.type), ['tfhd', 'tfdt', 'trun']);
  assert.equal(u32At(traf[0].body, 0), 0x00020000); // default-base-is-moof
  assert.equal(u32At(traf[0].body, 4), 1);          // track_ID

  // tfdt v1 64-bit
  assert.equal(traf[1].body[0], 1);
  assert.equal(u32At(traf[1].body, 4), 1);
  assert.equal(u32At(traf[1].body, 8), 0x05dc);

  // trun: data_offset === moof.size + 8, duration, size, keyframe flags
  const trun = traf[2].body;
  assert.equal(u32At(trun, 0), 0x00000701);
  assert.equal(u32At(trun, 4), 1);                    // sample_count
  assert.equal(u32At(trun, 8), keyTop[0].size + 8);   // data_offset -> mdat payload
  assert.equal(u32At(trun, 12), 1500);                // sample_duration
  assert.equal(u32At(trun, 16), 4 + idr.length);      // sample_size (SPS/PPS/AUD stripped)
  assert.equal(u32At(trun, 20), 0x02000000);          // keyframe sample_flags

  // mdat: 4-byte BE length + IDR NAL
  const mdat = keyTop[1].body;
  assert.equal(mdat.byteLength, 4 + idr.length);
  assert.equal(u32At(mdat, 0), idr.length);
  assert.deepEqual([...mdat.subarray(4)], [...idr]);

  // Delta frame flags
  const deltaSeg = buildFmp4MediaSegment(8, 1500, 1500, [slice], false);
  const deltaTop = parseBoxes(deltaSeg);
  const deltaTrun = parseBoxes(parseBoxes(deltaTop[0].body)[1].body)[2].body;
  assert.equal(u32At(deltaTrun, 16), 4 + slice.length);
  assert.equal(u32At(deltaTrun, 20), 0x01010000);     // non-keyframe sample_flags
});

test('mse: MseDecoderPool handles ManagedMediaSource, serialized queue, 0-FPS IDR paint, live-edge snap, trim, discontinuity, and empty sync([])', () => {
  const g = globalThis as any;
  const orig = {
    document: g.document,
    ManagedMediaSource: g.ManagedMediaSource,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };

  let createdVideo: any = null, createdMs: any = null, createdSb: any = null;
  let rafId = 1;
  const rafs = new Map<number, () => void>();
  const appended: Uint8Array[] = [];
  const removed: [number, number][] = [];

  class FakeSB extends EventTarget {
    mode = 'segments';
    updating = false;
    ranges: [number, number][] = [];
    get buffered() {
      const r = this.ranges;
      return { length: r.length, start: (i: number) => r[i][0], end: (i: number) => r[i][1] };
    }
    appendBuffer(buf: Uint8Array) {
      assert.equal(this.updating, false, 'appendBuffer called while updating');
      this.updating = true;
      appended.push(new Uint8Array(buf));
    }
    remove(s: number, e: number) {
      assert.equal(this.updating, false, 'remove called while updating');
      this.updating = true;
      removed.push([s, e]);
      this.ranges = this.ranges.length ? [[Math.max(this.ranges[0][0], e), this.ranges[0][1]]] : [];
    }
    finish() { this.updating = false; this.dispatchEvent(new Event('updateend')); }
  }

  class FakeMMS extends EventTarget {
    static isTypeSupported = () => true;
    readyState = 'closed';
    addSourceBuffer(mime: string) {
      assert.match(mime, /^video\/mp4; codecs="avc1\.640033"$/);
      createdSb = new FakeSB();
      return createdSb;
    }
    constructor() { super(); createdMs = this; }
  }

  class FakeVideo extends EventTarget {
    muted = false; defaultMuted = false; playsInline = false; autoplay = false; disableRemotePlayback = false;
    style = { cssText: '' };
    attrs: Record<string, string> = {};
    srcObject: any = null;
    currentTime = 0;
    paused = true;
    readyState = 0;
    videoWidth = 0;
    videoHeight = 0;
    playCalls = 0;
    vfcCb: ((now: number, meta: { mediaTime: number }) => void) | null = null;
    onloadeddata: (() => void) | null = null;
    oncanplay: (() => void) | null = null;
    onerror: (() => void) | null = null;
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    removeAttribute(k: string) { delete this.attrs[k]; }
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    remove() {}
    requestVideoFrameCallback(cb: (now: number, meta: { mediaTime: number }) => void) { this.vfcCb = cb; }
  }

  g.document = { createElement: () => (createdVideo = new FakeVideo()), body: { append() {} } };
  g.ManagedMediaSource = FakeMMS;
  g.requestAnimationFrame = (fn: () => void) => { const id = rafId++; rafs.set(id, fn); return id; };
  g.cancelAnimationFrame = (id: number) => { rafs.delete(id); };

  try {
    const frames: { sid: number; ptsUs: number }[] = [];
    const keyReqs: { sid: number; r: string }[] = [];
    const drops: number[] = [];
    const pool = new MseDecoderPool(
      (sid, _v, ptsUs) => frames.push({ sid, ptsUs }),
      (sid, r) => keyReqs.push({ sid, r }),
      () => false,
      (sid) => drops.push(sid),
    );

    pool.sync([{ id: 1, codec: 'avc1.640033', w: 1280, h: 720, fps: 60 }]);
    assert.ok(createdVideo && createdMs);
    assert.equal(createdVideo.disableRemotePlayback, true);
    assert.equal(createdVideo.srcObject, createdMs);
    assert.equal(createdVideo.muted, true);
    assert.equal(createdVideo.playsInline, true);

    const cfgPay = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0, 0, 0, 1, 0x68, 0xeb, 0xe3]);
    const idrPay = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]);
    const delPay = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x01]);
    const hdr = (type: number, ptsUs: number, flags = 0) => ({ type, flags, streamId: 1, seq: 1, layoutEpoch: 1, encLatUs: 0, ptsUs });

    // Queue config + first IDR before sourceopen (must not drop or throw)
    pool.feed(hdr(1, 0), cfgPay);
    pool.feed(hdr(2, 10000), idrPay);
    assert.equal(appended.length, 0);

    // Open ManagedMediaSource -> appends init segment first
    createdMs.readyState = 'open';
    createdMs.dispatchEvent(new Event('sourceopen'));
    assert.equal(appended.length, 1);
    assert.equal(parseBoxes(appended[0])[0].type, 'ftyp');

    // Finish init -> automatically appends IDR media segment (serialized)
    createdSb.finish();
    assert.equal(appended.length, 2);
    assert.equal(parseBoxes(appended[1])[0].type, 'moof');

    // Simulate 0-FPS single IDR buffered [0, 0.01667] -> play() + currentTime nudge + instant paint
    createdSb.ranges = [[0, 1 / 60]];
    createdVideo.readyState = 2;
    createdVideo.videoWidth = 1280;
    createdVideo.videoHeight = 720;
    createdSb.finish();
    assert.equal(createdVideo.playCalls, 1);
    assert.equal(createdVideo.currentTime, 0);

    // Flush rAF fallback paint and rVFC paint
    for (const [id, fn] of [...rafs]) rafs.delete(id), fn();
    assert.deepEqual(frames.at(-1), { sid: 1, ptsUs: 10000 });
    createdVideo.vfcCb?.(16, { mediaTime: 0 });
    assert.deepEqual(frames.at(-1), { sid: 1, ptsUs: 10000 });

    // Pitfall 2: live-edge snap (> 0.12s behind) & buffer trim (> 3.0s)
    createdSb.ranges = [[0, 3.5]];
    createdVideo.currentTime = 0.2;
    pool.feed(hdr(3, 20000), delPay);
    assert.ok(Math.abs(createdVideo.currentTime - 3.48) < 1e-6);
    assert.deepEqual(removed, [[0, 2.5]]);
    createdSb.finish(); // finish trim -> appends queued delta segment
    assert.equal(appended.length, 3);

    // Backlog > 8 delta frames drops stale queued deltas cleanly and requests keyframe
    for (let i = 0; i < 10; i++) pool.feed(hdr(3, 30000 + i), delPay);
    assert.equal(keyReqs.at(-1)?.r, 'stall');

    // DISCONTINUITY + KEY clears queue and keeps tfdt contiguous
    pool.feed(hdr(2, 50000, 1), idrPay);
    createdSb.finish();
    const lastMoof = parseBoxes(appended.at(-1)!)[0];
    const lastTfdt = parseBoxes(parseBoxes(lastMoof.body)[1].body)[1].body;
    assert.equal(u32At(lastTfdt, 8), 2 * 1500);

    // Mode 3 0-visible-window empty streams closes unused decoders cleanly
    pool.sync([]);
    assert.deepEqual(drops, [1]);
    pool.closeAll();
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 6. DOM Input Pointer Lock State Machine (platform/dom_input.ts)
// ---------------------------------------------------------------------------

test('dom_input: Pointer Lock recapture swallow, fallback, rel/buttons/wheel, Esc release, lockDenied, syncPointerLock', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window };

  const makeClassList = () => {
    const s = new Set<string>();
    return { toggle(c: string, v?: boolean) { const on = v ?? !s.has(c); on ? s.add(c) : s.delete(c); return on; } };
  };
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
    classList = makeClassList();
    textContent = '';
    value = '';
    width = 640;
    height = 480;
    onclick: any = null;
    constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
    append(...els: any[]) { for (const e of els) { e.parentElement = this; this.children.push(e); } }
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 480 }; }
    setPointerCapture() {}
    blur() {}
  }

  const fakeDoc = new FakeTarget() as any;
  fakeDoc.pointerLockElement = null;
  fakeDoc.activeElement = null;
  fakeDoc.createElement = (tag: string) => new FakeEl(tag);
  let exitCalls = 0;
  fakeDoc.exitPointerLock = () => {
    exitCalls++;
    if (fakeDoc.pointerLockElement) {
      fakeDoc.pointerLockElement = null;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    }
  };
  const fakeWin = new FakeTarget() as any;
  fakeWin.isSecureContext = false; // verify plain HTTP LAN works without SecureContext!

  g.document = fakeDoc;
  g.window = fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts');
    const sent: any[] = [];
    const lay = createLayoutState();
    const vp = { w: 1280, h: 720 };
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true, true), makeTile(2, 1, false, false)]), vp);

    const wsEl = new FakeEl('div');
    const col1 = new FakeEl('div') as any; col1._id = 1;
    const cv1 = new FakeEl('canvas') as any;
    col1.append(cv1); wsEl.append(col1);

    let reqOpts: any[] = [];
    let lockMode: 'ok' | 'fallback_ok' | 'deny' | 'cooldown_sec' = 'fallback_ok';
    cv1.requestPointerLock = (opts?: any) => {
      reqOpts.push(opts);
      if (lockMode === 'fallback_ok' && opts?.unadjustedMovement) {
        // Real Chromium ordering: Promise rejects with NotSupportedError BEFORE the queued
        // pointerlockerror macrotask fires (after fallback already started!).
        setTimeout(() => fakeDoc.dispatchEvent({ type: 'pointerlockerror' }), 0);
        return Promise.reject(Object.assign(new Error('not supported'), { name: 'NotSupportedError' }));
      }
      if (lockMode === 'cooldown_sec') {
        // Simulate Chromium 1.25s post-Esc SecurityError + pointerlockerror
        fakeDoc.dispatchEvent({ type: 'pointerlockerror' });
        return Promise.reject(Object.assign(new Error('The user has exited the lock before this request was completed.'), { name: 'SecurityError' }));
      }
      if (lockMode === 'deny') {
        return Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
      }
      fakeDoc.pointerLockElement = cv1;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
      return Promise.resolve();
    };

    const imeEl = new FakeEl('textarea') as any;
    const barEl = new FakeEl('div') as any;
    let blocked = false, focused: number[] = [], lockUiUpdates = 0;
    dom.initInput(
      (m) => sent.push(m),
      lay,
      (id) => { focused.push(id); focusWindow(lay, id, vp); },
      () => blocked,
      () => {},
      () => {},
      wsEl as any,
      imeEl,
      barEl,
      () => { lockUiUpdates++; },
    );

    const firePtr = (type: string, props: Record<string, any> = {}) => {
      wsEl.dispatchEvent({
        type, target: cv1, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 0,
        clientX: 100, clientY: 100, movementX: 0, movementY: 0, timeStamp: 50,
        preventDefault() {},
        ...props,
      });
    };
    const fireWheel = (props: Record<string, any> = {}) => {
      wsEl.dispatchEvent({
        type: 'wheel', target: cv1, deltaX: 0, deltaY: 120, deltaMode: 0, altKey: false, timeStamp: 60,
        preventDefault() {},
        ...props,
      });
    };

    // 1. Recapture click swallows pointerdown, retries without unadjustedMovement, enters lock, swallows matching pointerup
    firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(reqOpts.length, 2);
    assert.deepEqual(reqOpts[0], { unadjustedMovement: true });
    assert.equal(reqOpts[1], undefined);
    assert.equal(dom.getLockedWinId(), 1);
    assert.deepEqual(focused, [1]);
    assert.deepEqual(sent, [{ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: true }]);
    assert.ok(lockUiUpdates > 0);
    // Matching pointerup of recapture click is swallowed!
    firePtr('pointerup', { pointerId: 1, button: 0, buttons: 0 });
    assert.equal(sent.length, 1);

    // 2. Locked relative movement skips (0,0) and sends op:'rel'
    sent.length = 0;
    firePtr('pointermove', { button: -1, movementX: 0, movementY: 0 });
    assert.equal(sent.length, 0);
    firePtr('pointermove', { button: -1, movementX: 12, movementY: -5, timeStamp: 100 });
    assert.deepEqual(sent, [{ t: 'pointer', winId: 1, op: 'rel', dx: 12, dy: -5, src: 'mouse', ts: 100 }]);

    // 3. Locked buttons omit x and y, and chorded button during pointermove works
    sent.length = 0;
    firePtr('pointerdown', { button: 0, buttons: 1, timeStamp: 110 });
    assert.deepEqual(sent[0], { t: 'pointer', winId: 1, op: 'down', btn: 272, src: 'mouse', ts: 110 });
    assert.equal('x' in sent[0], false);
    assert.equal('y' in sent[0], false);
    // Chorded RMB press while holding LMB
    firePtr('pointermove', { button: 2, buttons: 3, movementX: 2, movementY: 0, timeStamp: 115 });
    assert.deepEqual(sent[1], { t: 'pointer', winId: 1, op: 'rel', dx: 2, dy: 0, src: 'mouse', ts: 115 });
    assert.deepEqual(sent[2], { t: 'pointer', winId: 1, op: 'down', btn: 273, src: 'mouse', ts: 115 });
    assert.equal('x' in sent[2], false);
    // Spurious pointerout & pointercancel while locked are ignored
    firePtr('pointerout', {});
    firePtr('pointercancel', {});
    assert.equal(sent.length, 3);

    // 4. Locked wheel emits x:0, y:0
    sent.length = 0;
    fireWheel({ deltaY: 120, timeStamp: 120 });
    assert.deepEqual(sent, [{ t: 'wheel', winId: 1, x: 0, y: 0, dx: 0, dy: 15, discrete: true, ts: 120 }]);

    // 5. Hold a key, then simulate Esc unlock -> releases held buttons (272, 273) & key (W=17) + sends win_ctrl ptr_lock false
    fakeWin.dispatchEvent({
      type: 'keydown', code: 'KeyW', isComposing: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
      timeStamp: 125, preventDefault() {}, getModifierState: () => false,
    });
    sent.length = 0;
    fakeDoc.pointerLockElement = null;
    fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    assert.equal(dom.getLockedWinId(), 0);
    assert.deepEqual(sent.filter((m) => m.t === 'pointer'), [
      { t: 'pointer', winId: 1, op: 'up', btn: 272, src: 'mouse', ts: 0 },
      { t: 'pointer', winId: 1, op: 'up', btn: 273, src: 'mouse', ts: 0 },
    ]);
    assert.deepEqual(sent.filter((m) => m.t === 'key'), [
      { t: 'key', winId: 1, code: 17, down: false, mods: 0, locked: -1, ts: 0 },
    ]);
    assert.deepEqual(sent.at(-1), { t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: false });

    // 6. Chromium 1.25s post-Esc cooldown SecurityError MUST NOT poison lockDenied or trigger pointless retry!
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      // Simulate Esc unlock at fakeNow, then click twice inside 2000ms cooldown window
      lockMode = 'ok';
      dom.requestWinPointerLock(cv1, 1);
      assert.equal(dom.getLockedWinId(), 1);
      fakeDoc.pointerLockElement = null;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
      assert.equal(dom.getLockedWinId(), 0);

      sent.length = 0;
      reqOpts.length = 0;
      lockMode = 'cooldown_sec';
      fakeNow += 300;
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(dom.getLockedWinId(), 0);
      assert.equal(dom.isPointerLockDenied(1), false);
      assert.equal(reqOpts.length, 1); // SecurityError skips pointless unadjustedMovement fallback retry!
      // Failure immediately clears swallowLockPid so pointer events never hang
      firePtr('pointermove', { pointerId: 1, button: -1, buttons: 0, clientX: 200, clientY: 150 });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].op, 'move');
      firePtr('pointerup', { pointerId: 1, button: 0, buttons: 0 });
      assert.equal(sent.length, 2);
      assert.equal(sent[1].op, 'up');

      // Second impatient click still inside cooldown (<2000ms) STILL does NOT poison lockDenied
      fakeNow += 400;
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(dom.isPointerLockDenied(1), false);

      // Once cooldown clears (>1.25s), clicking <canvas> re-locks cleanly!
      fakeNow += 1000;
      sent.length = 0;
      lockMode = 'ok';
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(dom.getLockedWinId(), 1);
      assert.equal(sent.at(-1)?.op, 'ptr_lock');
      assert.equal(sent.at(-1)?.ptrLocked, true);

      // 6b. Chorded buttons during recapture click: hold Left (recapture), press Right, release Left, release Right!
      sent.length = 0;
      firePtr('pointermove', { pointerId: 1, button: 2, buttons: 3, movementX: 4, movementY: -1, timeStamp: 150 });
      assert.deepEqual(sent, [
        { t: 'pointer', winId: 1, op: 'rel', dx: 4, dy: -1, src: 'mouse', ts: 150 },
        { t: 'pointer', winId: 1, op: 'down', btn: 273, src: 'mouse', ts: 150 },
      ]);
      // Release Left (swallowed recapture btn) while holding Right -> Left up swallowed, Right remains down!
      sent.length = 0;
      firePtr('pointermove', { pointerId: 1, button: 0, buttons: 2, movementX: 0, movementY: 0, timeStamp: 155 });
      assert.equal(sent.length, 0);
      // Release Right -> Right up delivered cleanly, zero stuck buttons!
      firePtr('pointerup', { pointerId: 1, button: 2, buttons: 0, timeStamp: 160 });
      assert.deepEqual(sent, [{ t: 'pointer', winId: 1, op: 'up', btn: 273, src: 'mouse', ts: 160 }]);

      // Simultaneous chorded release via pointerup { buttons: 0 } flushes missed chorded buttons
      sent.length = 0;
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1, timeStamp: 170 });
      firePtr('pointermove', { pointerId: 1, button: -1, buttons: 3, movementX: 1, movementY: 0, timeStamp: 171 });
      assert.deepEqual(sent, [
        { t: 'pointer', winId: 1, op: 'down', btn: 272, src: 'mouse', ts: 170 },
        { t: 'pointer', winId: 1, op: 'rel', dx: 1, dy: 0, src: 'mouse', ts: 171 },
        { t: 'pointer', winId: 1, op: 'down', btn: 273, src: 'mouse', ts: 171 },
      ]);
      sent.length = 0;
      firePtr('pointerup', { pointerId: 1, button: 2, buttons: 0, timeStamp: 175 });
      assert.deepEqual(sent, [
        { t: 'pointer', winId: 1, op: 'up', btn: 273, src: 'mouse', ts: 175 },
        { t: 'pointer', winId: 1, op: 'up', btn: 272, src: 'mouse', ts: 175 },
      ]);

      // 6c. Outside cooldown (>2000ms), 2 consecutive non-cooldown failures poison lockDenied -> absolute fallback!
      fakeDoc.pointerLockElement = null;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
      fakeNow += 2500;
      sent.length = 0;
      lockMode = 'deny';
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(dom.getLockedWinId(), 0);
      assert.equal(dom.isPointerLockDenied(1), false); // 1st failure does not poison yet
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(dom.getLockedWinId(), 0);
      assert.equal(dom.isPointerLockDenied(1), true); // 2nd consecutive non-cooldown failure enters fallback
      // Next click is NOT swallowed -> sends normal absolute pointer down with x, y
      sent.length = 0;
      firePtr('pointerdown', { pointerId: 1, button: 0, buttons: 1, clientX: 320, clientY: 240, timeStamp: 200 });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].op, 'down');
      assert.equal(sent[0].x, 320);
      assert.equal(sent[0].y, 240);
    } finally {
      Date.now = realNow;
    }

    // 7. requestWinPointerLock clears lockDenied and succeeds when allowed again
    sent.length = 0;
    lockMode = 'ok';
    dom.requestWinPointerLock(cv1, 1);
    assert.equal(dom.getLockedWinId(), 1);
    assert.deepEqual(sent, [{ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: true }]);

    // 8. syncPointerLock exits lock when guest clears ptrLocked (and also when blocked or focus changes)
    sent.length = 0;
    applyWinMeta(lay, { t: 'win_meta', winId: 1, ptrLocked: false });
    const prevExits = exitCalls;
    dom.syncPointerLock(lay);
    assert.equal(exitCalls, prevExits + 1);
    assert.equal(dom.getLockedWinId(), 0);
    assert.deepEqual(sent, [{ t: 'win_ctrl', winId: 1, op: 'ptr_lock', ptrLocked: false }]);

    // 9. Re-lock then exit on isBlocked() === true
    applyWinMeta(lay, { t: 'win_meta', winId: 1, ptrLocked: true });
    dom.requestWinPointerLock(cv1, 1);
    assert.equal(dom.getLockedWinId(), 1);
    blocked = true;
    dom.syncPointerLock(lay);
    assert.equal(dom.getLockedWinId(), 0);
    blocked = false;

    // 10. clearPointerLockState resets without sending spurious win_ctrl on disconnect
    dom.requestWinPointerLock(cv1, 1);
    assert.equal(dom.getLockedWinId(), 1);
    sent.length = 0;
    dom.clearPointerLockState();
    assert.equal(dom.getLockedWinId(), 0);
    fakeDoc.pointerLockElement = null;
    fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    assert.equal(sent.length, 0);
  } finally {
    Object.assign(g, orig);
  }
});
