import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildDropHeaders, formatBytes, MAX_CLIP_IMAGE_BYTES, MAX_DROP_BATCH_BYTES,
  MAX_DROP_FILE_BYTES, MAX_DROP_FILES, parseControlMessage, parseServerMessage,
  pickImageMime, randomHex16, validateControlMessage, validateDropFiles,
  type LayoutMsg, type LayoutTile,
} from '../core/proto.ts';
import { applyLayout, createLayoutState, focusWindow } from '../core/layout.ts';
import { createSession, sessionHasFeature, sessionOnControl, sessionOnOpen } from '../core/session.ts';

const makeTile = (
  winId: number, streamId = 1, focused = false,
  dims: Partial<LayoutTile> = {},
): LayoutTile => ({
  winId, streamId,
  x: 0, y: 0, w: 800, h: 600,
  lw: 800, lh: 600, scale: 1,
  title: `win-${winId}`, appId: `app-${winId}`, parentWinId: 0, focused, imeActive: true,
  ...dims,
});

const makeLayout = (epoch: number, tiles: LayoutTile[]): LayoutMsg => ({
  t: 'layout', epoch, gutter: 64,
  streams: [{ id: 1, codec: 'avc1.640033', w: 1600, h: 900, fps: 60 }],
  tiles,
});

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

function makeFakeDom() {
  const fakeDoc = new FakeTarget() as any;
  fakeDoc.pointerLockElement = null;
  fakeDoc.activeElement = null;
  fakeDoc.hidden = false;
  const createdDownloads: { href: string; download: string }[] = [];
  let canvasDrawCalls = 0;

  class FakeEl extends FakeTarget {
    tagName: string;
    parentElement: any = null;
    children: any[] = [];
    className = '';
    hidden = false;
    type = '';
    accept = '';
    placeholder = '';
    rows = 0;
    src = '';
    alt = '';
    href = '';
    download = '';
    title = '';
    value = '';
    files: any = null;
    width = 800;
    height = 600;
    rect = { left: 0, top: 0, width: 800, height: 600 };
    style: Record<string, string> = { left: '0px', top: '0px' };
    onclick: any = null;
    clicked = 0;
    classList = (() => {
      const s = new Set<string>();
      return {
        toggle(c: string, v?: boolean) { const on = v ?? !s.has(c); on ? s.add(c) : s.delete(c); return on; },
        contains(c: string) { return s.has(c); },
      };
    })();
    _text = '';
    get textContent() { return this._text; }
    set textContent(v: string) { this._text = v; if (v === '') this.children = []; }
    constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
    append(...els: any[]) { for (const e of els) { e.parentElement = this; this.children.push(e); } }
    contains(n: any): boolean {
      if (n === this) return true;
      return this.children.some((c) => c === n || c.contains?.(n));
    }
    getBoundingClientRect() { return this.rect; }
    setPointerCapture() {}
    focus() { fakeDoc.activeElement = this; }
    blur() { if (fakeDoc.activeElement === this) fakeDoc.activeElement = null; }
    click() {
      this.clicked++;
      if (this.tagName === 'A' && this.download) createdDownloads.push({ href: this.href, download: this.download });
      this.onclick?.();
    }
    getContext(kind: string) {
      if (kind === '2d') return { drawImage: () => { canvasDrawCalls++; } };
      return null;
    }
    toBlob(cb: (b: Blob | null) => void, mime: string) {
      cb(new Blob(['converted-png-bytes'], { type: mime }));
    }
  }

  fakeDoc.createElement = (tag: string) => new FakeEl(tag);
  fakeDoc.exitPointerLock = () => {
    if (fakeDoc.pointerLockElement) {
      fakeDoc.pointerLockElement = null;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    }
  };

  const fakeWin = new FakeTarget() as any;
  fakeWin.isSecureContext = false;
  fakeWin.innerWidth = 1600;
  fakeWin.innerHeight = 900;
  fakeWin.matchMedia = () => ({ matches: false });
  fakeWin.navigator = {};

  const findAll = (root: FakeEl, pred: (el: FakeEl) => boolean): FakeEl[] => {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      if (pred(el)) out.push(el);
      for (const c of el.children) walk(c);
    };
    walk(root);
    return out;
  };

  return {
    fakeDoc, fakeWin, FakeEl, findAll,
    getDownloads: () => createdDownloads,
    getCanvasDrawCalls: () => canvasDrawCalls,
  };
}

const makeFile = (name: string, size: number, type = ''): File => {
  const f: any = new Blob([new Uint8Array(Math.min(size, 16))], { type });
  Object.defineProperty(f, 'name', { value: name });
  Object.defineProperty(f, 'size', { value: size });
  return f as File;
};

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------
// 1. Protocol constants, clipboard_img validation, and pure helpers
// ---------------------------------------------------------------------------

test('proto v1.1 drop & image-clipboard: constants, clipboard_img validation, features, and pure helpers', () => {
  assert.equal(MAX_DROP_FILE_BYTES, 128 * 1024 * 1024);
  assert.equal(MAX_DROP_BATCH_BYTES, 256 * 1024 * 1024);
  assert.equal(MAX_DROP_FILES, 16);
  assert.equal(MAX_CLIP_IMAGE_BYTES, 16 * 1024 * 1024);

  const valid = { t: 'clipboard_img', seq: 5, mime: 'image/png', size: 184320 };
  assert.deepEqual(validateControlMessage(valid), valid);
  assert.deepEqual(parseControlMessage(JSON.stringify(valid)), valid);
  assert.deepEqual(parseServerMessage(JSON.stringify(valid)), valid);

  // Forward-compat unknown fields preserved
  const extra = { ...valid, w: 800, h: 600 };
  assert.deepEqual(validateControlMessage(extra), extra);

  // Malformed clipboard_img rejections
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: -1, mime: 'image/png', size: 100 }), null);
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: 1, mime: '', size: 100 }), null);
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: 1, mime: 'image/png', size: 0 }), null);
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: 1, mime: 'image/png', size: MAX_CLIP_IMAGE_BYTES + 1 }), null);
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: '5', mime: 'image/png', size: 100 }), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'clipboard_img', seq: 'bad', mime: 'image/png', size: 10 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'clipboard_img', seq: 1, mime: 123, size: 10 })), null);

  // Session feature negotiation
  const s = createSession();
  sessionOnOpen(s, 'a'.repeat(32), { profiles: ['atlas-h264'], maxStreams: 4, maxTexSize: 4096, maxFps: 60 }, 100);
  sessionOnControl(s, {
    t: 'server_hello', v: 1, profile: 'atlas-h264', emitter: 'oronix',
    features: ['ime', 'clipboard', 'file-drop', 'image-clipboard'],
  }, 110);
  assert.equal(sessionHasFeature(s, 'file-drop'), true);
  assert.equal(sessionHasFeature(s, 'image-clipboard'), true);

  // formatBytes
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(122880), '120 KB');
  assert.equal(formatBytes(184320), '180 KB');
  assert.equal(formatBytes(1572864), '1.5 MB');
  assert.equal(formatBytes(16 * 1024 * 1024), '16 MB');
  assert.equal(formatBytes(128 * 1024 * 1024), '128 MB');

  // randomHex16
  const h1 = randomHex16(), h2 = randomHex16();
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.match(h2, /^[0-9a-f]{16}$/);
  assert.notEqual(h1, h2);

  // pickImageMime preference order
  assert.equal(pickImageMime(['text/plain', 'image/webp', 'image/jpeg', 'image/png']), 'image/png');
  assert.equal(pickImageMime(['text/html', 'image/webp', 'image/jpeg']), 'image/jpeg');
  assert.equal(pickImageMime(['image/gif', 'image/webp']), 'image/webp');
  assert.equal(pickImageMime(['text/plain', 'image/gif']), 'image/gif');
  assert.equal(pickImageMime(['text/plain', 'text/html']), null);

  // validateDropFiles limits
  assert.equal(validateDropFiles([{ name: 'empty.txt', size: 0 }]), null);
  assert.equal(validateDropFiles([{ name: 'exact.bin', size: MAX_DROP_FILE_BYTES }]), null);
  assert.equal(validateDropFiles(Array.from({ length: 16 }, (_, i) => ({ name: `f${i}`, size: 1024 }))), null);
  assert.match(validateDropFiles(Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, size: 1 })))!, /16/);
  assert.match(validateDropFiles([{ name: 'huge.iso', size: MAX_DROP_FILE_BYTES + 1 }])!, /huge\.iso.*128 MB/);
  assert.match(validateDropFiles([
    { name: 'a.bin', size: 100 * 1024 * 1024 },
    { name: 'b.bin', size: 100 * 1024 * 1024 },
    { name: 'c.bin', size: 60 * 1024 * 1024 },
  ])!, /256 MB/);

  // buildDropHeaders: single vs multi-file wire contract
  const single = buildDropHeaders('tok123', 7, 320.5, 140, '测试 文件.png', 'image/png', 0, 1);
  assert.deepEqual(single, {
    Authorization: 'Bearer tok123',
    'X-Cast-Win': '7',
    'X-Cast-X': '320.5',
    'X-Cast-Y': '140',
    'X-Cast-Name': encodeURIComponent('测试 文件.png'),
    'X-Cast-Mime': 'image/png',
    'X-Cast-Count': '1',
  });
  assert.equal('X-Cast-Batch' in single, false);
  assert.equal('X-Cast-Index' in single, false);

  const multi = buildDropHeaders('tok123', 7, 10, 20, 'a.txt', '', 2, 3, 'deadbeef01234567');
  assert.deepEqual(multi, {
    Authorization: 'Bearer tok123',
    'X-Cast-Win': '7',
    'X-Cast-X': '10',
    'X-Cast-Y': '20',
    'X-Cast-Name': 'a.txt',
    'X-Cast-Mime': '',
    'X-Cast-Count': '3',
    'X-Cast-Batch': 'deadbeef01234567',
    'X-Cast-Index': '2',
  });
});

// ---------------------------------------------------------------------------
// 2. Browser -> Linux File Drop (drag/hover, coordinate mapping, batch POST /drop)
// ---------------------------------------------------------------------------

test('dom_input file drop: hover highlight, loc() mapping, single/batch sequential POST /drop, staged/error/limit rejection, window preventDefault', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window, fetch: g.fetch };
  const h = makeFakeDom();
  g.document = h.fakeDoc;
  g.window = h.fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts?drop=1');
    const sent: any[] = [];
    const notes: { msg: string; kind: string; ms?: number }[] = [];
    const focusedWins: number[] = [];
    const lay = createLayoutState();
    const vp = { w: 1600, h: 900 };
    // Window 1: 4:3 content (800x600) inside 16:9 canvas (1600x900) -> pillarboxed to x=200..1400 (w=1200, h=900)
    applyLayout(lay, makeLayout(1, [
      makeTile(1, 1, true, { w: 800, h: 600, lw: 800, lh: 600 }),
      makeTile(2, 1, false, { w: 800, h: 600, lw: 800, lh: 600 }),
    ]), vp);

    const wsEl = new h.FakeEl('div');
    const col1 = new h.FakeEl('div') as any; col1._id = 1;
    const cv1 = new h.FakeEl('canvas') as any;
    cv1.rect = { left: 0, top: 0, width: 1600, height: 900 };
    col1.append(cv1); wsEl.append(col1);

    const col2 = new h.FakeEl('div') as any; col2._id = 2;
    const cv2 = new h.FakeEl('canvas') as any;
    cv2.rect = { left: 0, top: 0, width: 800, height: 600 };
    col2.append(cv2); wsEl.append(col2);

    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const modalEl = new h.FakeEl('div') as any; modalEl.hidden = true;

    let connected = true, tok = '0123456789abcdef0123456789abcdef', blocked = false;
    const features = new Set(['file-drop', 'image-clipboard']);

    dom.initInput(
      (m) => sent.push(m), lay,
      (id) => { focusedWins.push(id); focusWindow(lay, id, vp); },
      () => blocked || dom.isModalOpen(),
      () => {}, () => {}, wsEl as any, imeEl, barEl, () => {},
    );
    dom.initTransfer({
      getToken: () => tok,
      isConnected: () => connected,
      hasFeature: (f) => features.has(f),
      onNotify: (msg, kind = '', ms) => notes.push({ msg, kind, ms }),
      modalEl,
    });

    const makeDragEv = (type: string, target: any, dt: any = {}, extra: Record<string, any> = {}) => {
      const ev: any = {
        type, target, clientX: 800, clientY: 450, defaultPrevented: false,
        dataTransfer: { types: ['Files'], files: [], dropEffect: '', ...dt },
        preventDefault() { this.defaultPrevented = true; },
        ...extra,
      };
      return ev;
    };

    // 1. Window-level dragover/drop outside canvas prevents navigation with dropEffect='none'
    const topbar = new h.FakeEl('div');
    const winOver = makeDragEv('dragover', topbar);
    h.fakeWin.dispatchEvent(winOver);
    assert.equal(winOver.defaultPrevented, true);
    assert.equal(winOver.dataTransfer.dropEffect, 'none');
    const winDrop = makeDragEv('drop', topbar);
    h.fakeWin.dispatchEvent(winDrop);
    assert.equal(winDrop.defaultPrevented, true);

    // 2. Drag hover over canvas highlights .c with .drop, sets copy, transitions cleanly col1 -> col2 -> leave
    const over1 = makeDragEv('dragover', cv1);
    wsEl.dispatchEvent(over1);
    h.fakeWin.dispatchEvent(over1); // bubble must NOT clobber dropEffect='copy'
    assert.equal(over1.defaultPrevented, true);
    assert.equal(over1.dataTransfer.dropEffect, 'copy');
    assert.equal(col1.classList.contains('drop'), true);
    assert.equal(notes.at(-1)?.msg, 'Drop files to send');

    // Move directly from col1 to col2: col2 highlighted, stale dragleave on col1 does NOT clear col2
    wsEl.dispatchEvent(makeDragEv('dragenter', cv2));
    assert.equal(col1.classList.contains('drop'), false);
    assert.equal(col2.classList.contains('drop'), true);
    wsEl.dispatchEvent(makeDragEv('dragleave', cv1, {}, { relatedTarget: cv2 }));
    assert.equal(col2.classList.contains('drop'), true);
    wsEl.dispatchEvent(makeDragEv('dragleave', cv2, {}, { relatedTarget: null }));
    assert.equal(col2.classList.contains('drop'), false);
    assert.equal(notes.at(-1)?.msg, '');

    // 3. Single-file drop on pillarboxed cv1: clientX=800 (center of 200..1400) -> logical x=400, clientY=450 -> y=300
    const calls: { url: string; init: any }[] = [];
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: true, path: '/run/user/0/dnd/a/报告.pdf' }) };
    };
    const f1 = makeFile('报告 1.pdf', 4096, 'application/pdf');
    const drop1 = makeDragEv('drop', cv1, { files: [f1] }, { clientX: 800, clientY: 450 });
    wsEl.dispatchEvent(drop1);
    await flushMicrotasks();

    assert.equal(drop1.defaultPrevented, true);
    assert.deepEqual(focusedWins, [1]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/drop');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(calls[0].init.headers, {
      Authorization: 'Bearer ' + tok,
      'X-Cast-Win': '1',
      'X-Cast-X': '400',
      'X-Cast-Y': '300',
      'X-Cast-Name': encodeURIComponent('报告 1.pdf'),
      'X-Cast-Mime': 'application/pdf',
      'X-Cast-Count': '1',
    });
    assert.equal(calls[0].init.body, f1);
    assert.equal(notes.at(-1)?.msg, 'Dropped 1 file(s)');
    assert.equal(notes.at(-1)?.kind, 'ok');
    assert.equal(h.fakeDoc.activeElement, imeEl, '#i IME focus restored after drop');

    // 4. Multi-file sequential batch (3 files) + staged response (accepted: false)
    calls.length = 0;
    notes.length = 0;
    let inFlight = 0, maxConcurrent = 0;
    const resolvers: (() => void)[] = [];
    g.fetch = (url: string, init: any) => {
      calls.push({ url, init });
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const idx = Number(init.headers['X-Cast-Index']);
      return new Promise((resolve) => {
        resolvers.push(() => {
          inFlight--;
          resolve({
            ok: true, status: 200,
            json: async () => (idx < 2 ? { ok: true, staged: true } : { ok: true, accepted: false, path: '/run/user/0/dnd/batch1' }),
          });
        });
      });
    };
    const batchFiles = [
      makeFile('a.txt', 100, 'text/plain'),
      makeFile('b.png', 200, 'image/png'),
      makeFile('c.bin', 300, ''),
    ];
    wsEl.dispatchEvent(makeDragEv('drop', cv2, { files: batchFiles }, { clientX: 120, clientY: 240 }));
    await flushMicrotasks();
    assert.equal(calls.length, 1, 'must upload sequentially (file 2 waits for file 1)');
    assert.equal(notes.at(-1)?.msg, 'Uploading 1/3…');
    resolvers.shift()!();
    await flushMicrotasks();
    assert.equal(calls.length, 2);
    assert.equal(notes.at(-1)?.msg, 'Uploading 2/3…');
    resolvers.shift()!();
    await flushMicrotasks();
    assert.equal(calls.length, 3);
    assert.equal(notes.at(-1)?.msg, 'Uploading 3/3…');
    resolvers.shift()!();
    await flushMicrotasks();

    assert.equal(maxConcurrent, 1, 'uploads must be strictly sequential');
    const bid = calls[0].init.headers['X-Cast-Batch'];
    assert.match(bid, /^[0-9a-f]{16}$/);
    for (let i = 0; i < 3; i++) {
      assert.equal(calls[i].init.headers['X-Cast-Batch'], bid);
      assert.equal(calls[i].init.headers['X-Cast-Index'], String(i));
      assert.equal(calls[i].init.headers['X-Cast-Count'], '3');
      assert.equal(calls[i].init.headers['X-Cast-Win'], '2');
      assert.equal(calls[i].init.headers['X-Cast-X'], '120');
      assert.equal(calls[i].init.headers['X-Cast-Y'], '240');
    }
    assert.equal(notes.at(-1)?.msg, 'Staged at /run/user/0/dnd/batch1');

    // 5. Rejections: >16 files, >128 MiB single file, >256 MiB batch -> ZERO fetch calls
    calls.length = 0;
    g.fetch = async (url: string, init: any) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: Array.from({ length: 17 }, (_, i) => makeFile(`f${i}.txt`, 10)) }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);
    assert.match(notes.at(-1)!.msg, /Too many files/);
    assert.equal(notes.at(-1)?.kind, 'er');

    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('big.bin', MAX_DROP_FILE_BYTES + 1)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);
    assert.match(notes.at(-1)!.msg, /big\.bin.*128 MB/);

    wsEl.dispatchEvent(makeDragEv('drop', cv1, {
      files: [makeFile('1.bin', 100 * 1024 * 1024), makeFile('2.bin', 100 * 1024 * 1024), makeFile('3.bin', 60 * 1024 * 1024)],
    }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);
    assert.match(notes.at(-1)!.msg, /256 MB/);

    // 6. Directory & empty-name filtering, plain text drop, and missing feature guard
    wsEl.dispatchEvent(makeDragEv('drop', cv1, {
      items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => makeFile('folder', 0) }],
      files: [makeFile('folder', 0)],
    }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);
    assert.equal(notes.at(-1)?.msg, 'Folders not supported');

    const textDrop = makeDragEv('drop', cv1, { types: ['text/plain'], files: [] });
    wsEl.dispatchEvent(textDrop);
    await flushMicrotasks();
    assert.equal(textDrop.defaultPrevented, true);
    assert.equal(calls.length, 0);

    // Feature disabled -> no highlight, no upload
    features.delete('file-drop');
    wsEl.dispatchEvent(makeDragEv('dragover', cv1));
    assert.equal(col1.classList.contains('drop'), false);
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('nope.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);

    // Pointer-locked window -> no highlight, no upload
    features.add('file-drop');
    h.fakeDoc.pointerLockElement = cv1;
    h.fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    assert.equal(dom.getLockedWinId(), 1);
    wsEl.dispatchEvent(makeDragEv('dragover', cv1));
    assert.equal(col1.classList.contains('drop'), false);
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('locked.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 0);
    h.fakeDoc.exitPointerLock();
    assert.equal(dom.getLockedWinId(), 0);

    // Server error mid-batch stops uploading further files
    features.add('file-drop');
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: false, status: 413, json: async () => ({ ok: false, msg: 'too_large' }) };
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('a.txt', 10), makeFile('b.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(notes.at(-1)?.msg, 'too_large');
    assert.equal(notes.at(-1)?.kind, 'er');
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 3. Browser -> Linux Image Clipboard (paste event, SecureContext read, plain HTTP Paste modal)
// ---------------------------------------------------------------------------

test('dom_input image paste: window paste event, SecureContext clipboard.read(), plain HTTP Paste modal image & text', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window, fetch: g.fetch };
  const h = makeFakeDom();
  g.document = h.fakeDoc;
  g.window = h.fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts?paste=1');
    const sent: any[] = [];
    const notes: { msg: string; kind: string }[] = [];
    const lay = createLayoutState();
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true)]), { w: 1280, h: 720 });

    const wsEl = new h.FakeEl('div');
    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const modalEl = new h.FakeEl('div') as any; modalEl.hidden = true;
    const tok = 'abcdef0123456789abcdef0123456789';
    const features = new Set(['image-clipboard']);
    const modalStates: boolean[] = [];

    dom.initInput(
      (m) => sent.push(m), lay, () => {},
      () => dom.isModalOpen(),
      () => {}, () => {}, wsEl as any, imeEl, barEl, () => {},
    );
    dom.initTransfer({
      getToken: () => tok,
      isConnected: () => true,
      hasFeature: (f) => features.has(f),
      onNotify: (msg, kind = '') => notes.push({ msg, kind }),
      modalEl,
      onModalChange: (open) => modalStates.push(open),
    });

    const calls: { url: string; init: any }[] = [];
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    // 1. Direct window 'paste' event with image/* -> POST /clip/image, no WS text
    const imgFile = makeFile('shot.png', 122880, 'image/png');
    let prevented = false;
    h.fakeWin.dispatchEvent({
      type: 'paste', target: imeEl,
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
        getData: () => 'ignored-text',
      },
      preventDefault() { prevented = true; },
    });
    await flushMicrotasks();
    assert.equal(prevented, true);
    assert.equal(sent.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/clip/image');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(calls[0].init.headers, {
      Authorization: 'Bearer ' + tok,
      'Content-Type': 'image/png',
    });
    assert.equal(calls[0].init.body, imgFile);
    assert.equal(notes.at(-1)?.msg, 'Pasted image (120 KB)');

    // Size > 16 MiB rejected client-side without fetch
    calls.length = 0;
    assert.equal(await dom.uploadClipImage(makeFile('huge.png', MAX_CLIP_IMAGE_BYTES + 1, 'image/png')), false);
    assert.equal(calls.length, 0);
    assert.match(notes.at(-1)!.msg, /16 MB/);

    // Unknown MIME defaults to application/octet-stream
    assert.equal(await dom.uploadClipImage(makeFile('raw.img', 1024, '')), true);
    assert.equal(calls[0].init.headers['Content-Type'], 'application/octet-stream');

    // 2. SecureContext Paste button -> prefers image/png from navigator.clipboard.read()
    calls.length = 0;
    h.fakeWin.isSecureContext = true;
    const scBlob = new Blob([new Uint8Array(2048)], { type: 'image/png' });
    let requestedMime = '';
    h.fakeWin.navigator = {
      clipboard: {
        read: async () => [{
          types: ['text/html', 'image/webp', 'image/png'],
          getType: async (m: string) => { requestedMime = m; return scBlob; },
        }],
        readText: async () => 'fallback-text',
      },
    };
    await dom.pasteClipboard();
    assert.equal(requestedMime, 'image/png');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/clip/image');
    assert.equal(sent.length, 0);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // SecureContext Paste button with text-only clipboard -> falls back to readText() -> WS clipboard
    calls.length = 0;
    h.fakeWin.navigator.clipboard.read = async () => [{ types: ['text/plain'], getType: async () => new Blob(['hi']) }];
    await dom.pasteClipboard();
    assert.equal(calls.length, 0);
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'fallback-text', seq: 1 }]);

    // SecureContext clipboard denied -> opens Paste modal
    h.fakeWin.navigator.clipboard.read = async () => { throw new Error('denied'); };
    h.fakeWin.navigator.clipboard.readText = async () => { throw new Error('denied'); };
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    dom.closeModal();
    assert.equal(dom.isModalOpen(), false);

    // 3. Plain HTTP LAN (isSecureContext = false) -> Paste modal
    h.fakeWin.isSecureContext = false;
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    assert.equal(modalStates.at(-1), true);
    const ta = h.findAll(modalEl, (e) => e.tagName === 'TEXTAREA')[0];
    assert.ok(ta, 'Paste modal must have textarea');
    assert.equal(h.fakeDoc.activeElement, ta, 'Paste modal textarea autofocused');
    assert.match(ta.placeholder, /Ctrl\+V/);

    // While Paste modal is open, Ctrl+V is NOT swallowed by onKey!
    let keyPrevented = false;
    h.fakeWin.dispatchEvent({
      type: 'keydown', code: 'KeyV', key: 'v', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 1, preventDefault() { keyPrevented = true; }, getModifierState: () => false,
    });
    assert.equal(keyPrevented, false);

    // Pasting image into modal textarea stops propagation, uploads via POST /clip/image, closes modal, restores IME!
    calls.length = 0;
    let stopped = false, modalPastePrev = false;
    const modalImg = makeFile('clip.webp', 4096, 'image/webp');
    const pasteEv = {
      type: 'paste', target: ta,
      clipboardData: { items: [{ kind: 'file', type: 'image/webp', getAsFile: () => modalImg }], getData: () => '' },
      stopPropagation() { stopped = true; },
      preventDefault() { modalPastePrev = true; },
    };
    ta.dispatchEvent(pasteEv);
    if (!stopped) h.fakeWin.dispatchEvent(pasteEv);
    await flushMicrotasks();
    assert.equal(stopped, true, 'modal paste must stopPropagation to avoid double upload');
    assert.equal(modalPastePrev, true);
    assert.equal(dom.isModalOpen(), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers['Content-Type'], 'image/webp');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Pasting text into modal textarea sends WS clipboard & closes modal
    sent.length = 0;
    await dom.pasteClipboard();
    const ta2 = h.findAll(modalEl, (e) => e.tagName === 'TEXTAREA')[0];
    ta2.dispatchEvent({
      type: 'paste', target: ta2,
      clipboardData: { items: [], getData: () => 'lan-pasted-text' },
      stopPropagation() {}, preventDefault() {},
    });
    assert.equal(dom.isModalOpen(), false);
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'lan-pasted-text', seq: 2 }]);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Typing text and clicking Send sends WS clipboard & closes modal
    sent.length = 0;
    await dom.pasteClipboard();
    const ta3 = h.findAll(modalEl, (e) => e.tagName === 'TEXTAREA')[0];
    ta3.value = 'typed-in-modal';
    h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Send')[0].click();
    assert.equal(dom.isModalOpen(), false);
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'typed-in-modal', seq: 3 }]);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // File input in Paste modal uploads selected image & closes modal
    calls.length = 0;
    await dom.pasteClipboard();
    const fi = h.findAll(modalEl, (e) => e.tagName === 'INPUT' && e.type === 'file')[0];
    assert.ok(fi && fi.accept === 'image/*');
    fi.files = [makeFile('pick.jpg', 8192, 'image/jpeg')];
    fi.dispatchEvent({ type: 'change', target: fi });
    await flushMicrotasks();
    assert.equal(dom.isModalOpen(), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers['Content-Type'], 'image/jpeg');

    // Escape closes modal without leaking key to Linux, restores focusIme()
    sent.length = 0;
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    let escPrev = false;
    h.fakeWin.dispatchEvent({
      type: 'keydown', code: 'Escape', key: 'Escape', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 2, preventDefault() { escPrev = true; }, getModifierState: () => false,
    });
    assert.equal(escPrev, true);
    assert.equal(dom.isModalOpen(), false);
    assert.equal(sent.length, 0);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Backdrop click closes modal & restores focusIme()
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    modalEl.dispatchEvent({ type: 'click', target: modalEl });
    assert.equal(dom.isModalOpen(), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 4. Linux -> Browser Image Clipboard (clipboard_img, GET /clip/image, SecureContext write, plain HTTP preview)
// ---------------------------------------------------------------------------

test('dom_input remote image clipboard: badge state, GET /clip/image Bearer, PNG conversion & ClipboardItem, plain HTTP preview & revokeObjectURL, text supersedes', async () => {
  const g = globalThis as any;
  const orig = {
    document: g.document, window: g.window, fetch: g.fetch,
    ClipboardItem: g.ClipboardItem, createImageBitmap: g.createImageBitmap,
    createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL,
  };
  const h = makeFakeDom();
  g.document = h.fakeDoc;
  g.window = h.fakeWin;

  const createdUrls: string[] = [], revokedUrls: string[] = [];
  let urlSeq = 0;
  URL.createObjectURL = () => { const u = `blob:http://lan/${++urlSeq}`; createdUrls.push(u); return u; };
  URL.revokeObjectURL = (u: string) => { revokedUrls.push(u); };

  try {
    const dom = await import('../platform/dom_input.ts?copy=1');
    const lay = createLayoutState();
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true)]), { w: 1280, h: 720 });
    const wsEl = new h.FakeEl('div');
    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const modalEl = new h.FakeEl('div') as any; modalEl.hidden = true;
    const tok = 'fedcba9876543210fedcba9876543210';

    const clipStates: any[] = [];
    const notes: { msg: string; kind: string }[] = [];

    dom.initInput(
      () => {}, lay, () => {}, () => dom.isModalOpen(),
      () => {}, () => {}, wsEl as any, imeEl, barEl, () => {},
    );
    dom.initTransfer({
      getToken: () => tok,
      isConnected: () => true,
      hasFeature: () => true,
      onNotify: (msg, kind = '') => notes.push({ msg, kind }),
      onClipState: (img) => clipStates.push(img),
      modalEl,
    });

    // 1. Receiving clipboard_img updates badge state
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 5, mime: 'image/jpeg', size: 184320 });
    assert.deepEqual(clipStates.at(-1), { seq: 5, mime: 'image/jpeg', size: 184320 });
    assert.deepEqual(dom.getRemoteClipImg(), { seq: 5, mime: 'image/jpeg', size: 184320 });

    // 2. SecureContext Copy -> GET /clip/image?seq=5 (Bearer, NO ?token=), converts JPEG -> PNG, writes ClipboardItem
    const fetchCalls: { url: string; init: any }[] = [];
    g.fetch = async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 200, blob: async () => new Blob(['fake-jpeg'], { type: 'image/jpeg' }) };
    };
    let bitmapClosed = false;
    g.createImageBitmap = async () => ({ width: 320, height: 240, close() { bitmapClosed = true; } });
    const writtenItems: any[] = [];
    g.ClipboardItem = class FakeClipboardItem {
      data: Record<string, Blob>;
      constructor(d: Record<string, Blob>) { this.data = d; }
    };
    h.fakeWin.isSecureContext = true;
    h.fakeWin.navigator = { clipboard: { write: async (items: any[]) => { writtenItems.push(...items); } } };

    await dom.copyClipboard();
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/clip/image?seq=5');
    assert.equal(fetchCalls[0].url.includes('token'), false, 'token must NEVER appear in query string');
    assert.deepEqual(fetchCalls[0].init.headers, { Authorization: 'Bearer ' + tok });
    assert.equal(h.getCanvasDrawCalls(), 1, 'non-PNG blob must convert via canvas');
    assert.equal(bitmapClosed, true, 'ImageBitmap must be closed');
    assert.equal(writtenItems.length, 1);
    assert.equal(writtenItems[0].data['image/png'].type, 'image/png');
    assert.equal(notes.at(-1)?.msg, 'Copied image');
    assert.equal(dom.isModalOpen(), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 2b. SecureContext Copy with PNG response writes directly without canvas conversion
    const drawsBefore = h.getCanvasDrawCalls();
    g.fetch = async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 200, blob: async () => new Blob(['raw-png'], { type: 'image/png' }) };
    };
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 8, mime: 'image/png', size: 1024 });
    await dom.copyClipboard();
    assert.equal(fetchCalls.at(-1)?.url, '/clip/image?seq=8');
    assert.equal(h.getCanvasDrawCalls(), drawsBefore, 'PNG must pass through without canvas re-encode');
    assert.equal(writtenItems.at(-1).data['image/png'].type, 'image/png');
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 5, mime: 'image/jpeg', size: 184320 });
    g.fetch = async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 200, blob: async () => new Blob(['fake-jpeg'], { type: 'image/jpeg' }) };
    };

    // 3. SecureContext clipboard.write() rejection -> falls back to Image Preview modal!
    h.fakeWin.navigator.clipboard.write = async () => { throw new Error('gesture expired'); };
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), true);
    assert.equal(createdUrls.length, 1);
    dom.closeModal();
    assert.deepEqual(revokedUrls, [createdUrls[0]]);

    // 4. Plain HTTP LAN -> opens Image Preview modal directly, supports Download & revokes URL on Close
    h.fakeWin.isSecureContext = false;
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), true);
    const imgEl = h.findAll(modalEl, (e) => e.tagName === 'IMG')[0];
    assert.ok(imgEl && imgEl.src === createdUrls[1]);
    const hint = h.findAll(modalEl, (e) => e.tagName === 'P')[0];
    assert.equal(hint.textContent, 'Right-click image to copy');

    const dlBtn = h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Download')[0];
    dlBtn.click();
    assert.deepEqual(h.getDownloads().at(-1), { href: createdUrls[1], download: 'clipboard.jpg' });

    const clsBtn = h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Close')[0];
    clsBtn.click();
    assert.equal(dom.isModalOpen(), false);
    assert.deepEqual(revokedUrls, [createdUrls[0], createdUrls[1]]);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 5. 404 expired image shows toast and does not open modal
    g.fetch = async () => ({ ok: false, status: 404 });
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), false);
    assert.equal(notes.at(-1)?.msg, 'Image expired');
    assert.equal(notes.at(-1)?.kind, 'er');

    // 6. Text clipboard supersedes clipboard_img and clears badge
    dom.onRemoteClipboard({ t: 'clipboard', text: 'plain-text-again', seq: 6 });
    assert.equal(clipStates.at(-1), null);
    assert.equal(dom.getRemoteClipImg(), null);

    // 7. Disconnect clear resets clipboard_img state
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 7, mime: 'image/png', size: 1024 });
    assert.equal(dom.getRemoteClipImg()?.seq, 7);
    dom.clearRemoteClipboardImg();
    assert.equal(dom.getRemoteClipImg(), null);
    assert.equal(clipStates.at(-1), null);
  } finally {
    URL.createObjectURL = orig.createObjectURL;
    URL.revokeObjectURL = orig.revokeObjectURL;
    Object.assign(g, {
      document: orig.document, window: orig.window, fetch: orig.fetch,
      ClipboardItem: orig.ClipboardItem, createImageBitmap: orig.createImageBitmap,
    });
  }
});

// ---------------------------------------------------------------------------
// 5. Template & Main wiring smoke checks
// ---------------------------------------------------------------------------

test('template.html & main.ts: wire #nt toast, #md modal, .drop highlight, clipboard_img, and disconnect cleanup', () => {
  const html = fs.readFileSync(new URL('../template.html', import.meta.url), 'utf8');
  assert.match(html, /<div id=nt hidden><\/div>/);
  assert.match(html, /<div id=md hidden><\/div>/);
  assert.match(html, /\.c\.drop::after/);
  assert.match(html, /\.prv\{/);

  const mainSrc = fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
  assert.match(mainSrc, /msg\.t === 'clipboard_img'/);
  assert.match(mainSrc, /onRemoteClipboardImg\(msg\)/);
  assert.match(mainSrc, /isInputBlocked = \(\) => .*isModalOpen\(\)/);
  assert.match(mainSrc, /initTransfer\(\{/);
  assert.match(mainSrc, /clearDropState\(\).*clearRemoteClipboardImg\(\).*closeModal\(false\)/);
  assert.match(mainSrc, /Copy image \(\$\{formatBytes/);
});
