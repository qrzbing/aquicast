import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeVideoHeader, decodeVideoPacket, encodeVideoHeader, isAllowedCastWsOrigin,
  parseControlMessage, parseServerMessage, parseTokenFragment, uvInset, validateControlMessage,
  type LayoutMsg, type LayoutTile, type WinCtrlMsg,
} from '../core/proto.ts';
import {
  applyLayout, applyWinMeta, arrangeWindows, createLayoutState, focusWindow,
  getExactEpoch, getFocusedWinId, getLatestLayout, getWindows, lookupLayoutEpoch,
  moveWindow, recordFramePts, resetLayout, resizeWindow, resolveEpoch, resolveLayoutForFrame,
  type TimerApi,
} from '../core/layout.ts';
import {
  BTN_EXTRA, BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, BTN_SIDE, LOCK_CAPS, LOCK_NUM,
  MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_SUPER, buildModMasks, codeToEvdev, mapPointerButton, normalizeWheel,
} from '../core/input_map.ts';
import {
  createSession, sessionBeginConnect, sessionGetStats, sessionOnClose, sessionOnControl,
  sessionOnOpen, sessionRecordFrame, sessionReportQueue, sessionRequestKeyframe, sessionTick,
} from '../core/session.ts';

const vectors = JSON.parse(
  fs.readFileSync(new URL('../../spec/vectors/vectors.json', import.meta.url), 'utf8'),
);

const toHex = (u: Uint8Array) => Buffer.from(u).toString('hex');
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

const makeTile = (winId: number, streamId = 1, focused = false): LayoutTile => ({
  winId, streamId, x: 0, y: 0, w: 640, h: 480, lw: 640, lh: 480, scale: 1,
  title: `win-${winId}`, appId: `app-${winId}`, parentWinId: 0, focused, imeActive: false,
});

const makeLayout = (epoch: number, tiles: LayoutTile[], streams = [{ id: 1, codec: 'avc1.640033', w: 2560, h: 1440, fps: 60 }]): LayoutMsg => ({
  t: 'layout', epoch, gutter: 64, streams, tiles,
});

// ---------------------------------------------------------------------------
// 1. Golden Vectors Parity (spec/vectors/vectors.json)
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

test('vectors: all 14 controlMessages validate, forward-compat, and reject malformed', () => {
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
// 2. Layout Ring Buffers, Diffing & Floating Window State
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

test('layout: diffing, win_meta without epoch bump, cascade/tile/drag/focus/debounced resize', () => {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const mockTimer: TimerApi = {
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  const lay = createLayoutState(mockTimer);
  const vp = { w: 1280, h: 720 };

  // 1 window -> auto-maximizes
  const d1 = applyLayout(lay, makeLayout(1, [makeTile(10, 1, true)]), vp);
  assert.equal(d1.addedStreams.length, 1);
  assert.equal(d1.addedWindows.length, 1);
  assert.equal(d1.removedWindows.length, 0);
  let wins = getWindows(lay);
  assert.equal(wins.length, 1);
  assert.deepEqual([wins[0].x, wins[0].y, wins[0].w, wins[0].h], [0, 0, 1280, 720]);

  // Add 2nd window -> cascades both on desktop
  const d2 = applyLayout(
    lay,
    makeLayout(2, [makeTile(10, 1, true), makeTile(20, 1, false)], [{ id: 1, codec: 'hvc1.1.6.L123.B0', w: 2560, h: 1440, fps: 60 }]),
    vp,
  );
  assert.equal(d2.updatedStreams.length, 1);
  assert.equal(d2.addedWindows.length, 1);
  assert.equal(d2.updatedWindows.length, 1);
  wins = getWindows(lay);
  assert.equal(wins.length, 2);
  assert.ok(wins[1].x > wins[0].x && wins[1].y > wins[0].y);

  // Tile layout places side-by-side without overlap
  arrangeWindows(lay, vp, true);
  wins = getWindows(lay);
  assert.equal(wins[0].x, 0);
  assert.equal(wins[1].x, 640);
  assert.equal(wins[0].w, 640);

  // Focus raises z-order
  assert.equal(focusWindow(lay, 10), true);
  assert.equal(getFocusedWinId(lay), 10);
  assert.equal(getWindows(lay).at(-1)?.winId, 10);

  // Drag clamping keeps window reachable
  const moved = moveWindow(lay, 10, -2000, -50, vp);
  assert.ok(moved);
  assert.equal(moved.x, 80 - moved.w);
  assert.equal(moved.y, 0);

  // win_meta updates title & imeActive without bumping epoch
  const meta = applyWinMeta(lay, { t: 'win_meta', winId: 10, title: 'nvim', imeActive: true });
  assert.equal(meta?.title, 'nvim');
  assert.equal(meta?.imeActive, true);
  assert.equal(getLatestLayout(lay)?.epoch, 2);

  // Resize debounce (200ms): rapid resizes only commit the last one
  const emitted: WinCtrlMsg[] = [];
  resizeWindow(lay, 10, 800, 600, 1.5, (m) => emitted.push(m));
  resizeWindow(lay, 10, 900, 624, 1.5, (m) => emitted.push(m));
  assert.equal(timers.size, 1);
  const [[tid, entry]] = [...timers.entries()];
  assert.equal(entry.ms, 200);
  timers.delete(tid);
  entry.fn();
  assert.deepEqual(emitted, [{ t: 'win_ctrl', winId: 10, op: 'resize', w: 900, h: 600, scale: 1.5 }]);

  // Pending resize cancelled when window closes; remaining single window auto-maximizes
  resizeWindow(lay, 20, 700, 500, 1, (m) => emitted.push(m));
  assert.equal(timers.size, 1);
  const d3 = applyLayout(lay, makeLayout(3, [makeTile(10, 1, true)]), vp);
  assert.deepEqual(d3.removedWindows, [20]);
  assert.equal(timers.size, 0);
  assert.deepEqual([getWindows(lay)[0].w, getWindows(lay)[0].h], [1280, 720]);

  resetLayout(lay);
  assert.equal(getLatestLayout(lay), null);
  assert.equal(getWindows(lay).length, 0);
});

// ---------------------------------------------------------------------------
// 3. Input Mapping (evdev, XKB masks, pointer buttons, wheel)
// ---------------------------------------------------------------------------

test('input_map: evdev keycodes, XKB masks, pointer buttons, wheel normalization', () => {
  assert.equal(codeToEvdev('Escape'), 1);
  assert.equal(codeToEvdev('Digit1'), 2);
  assert.equal(codeToEvdev('Digit0'), 11);
  assert.equal(codeToEvdev('KeyQ'), 16);
  assert.equal(codeToEvdev('KeyA'), 30);
  assert.equal(codeToEvdev('KeyZ'), 44);
  assert.equal(codeToEvdev('KeyM'), 50);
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

// ---------------------------------------------------------------------------
// 4. Session State Machine (auth, heartbeat, throttle, stall, stats)
// ---------------------------------------------------------------------------

test('session: auth handshake, ping/pong heartbeat & timeout, keyframe throttle, stall, stats', () => {
  const s = createSession();
  const caps = { profiles: ['atlas-hevc', 'atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60 };

  sessionBeginConnect(s);
  assert.equal(s._state, 'connecting');

  const hello = sessionOnOpen(s, '0123456789abcdef0123456789abcdef', caps, 1000);
  assert.equal(s._state, 'authenticating');
  assert.equal(hello.t, 'client_hello');
  assert.equal(hello.v, 1);

  // Auth timeout at 3000ms
  assert.deepEqual(sessionTick(s, 3999), {});
  const sTimeout = createSession();
  sessionOnOpen(sTimeout, 'tok', caps, 1000);
  assert.deepEqual(sessionTick(sTimeout, 4000), { timedOut: 'auth' });
  assert.equal(sTimeout._state, 'error');

  // Complete handshake
  assert.deepEqual(
    sessionOnControl(s, { t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix', features: ['ime'] }, 1050),
    {},
  );
  assert.equal(s._state, 'connected');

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

  // Fatal close codes
  sessionOnClose(s, 4001, 'invalid_auth');
  assert.equal(s._state, 'error');
  assert.equal(s._closeCode, 4001);
});
