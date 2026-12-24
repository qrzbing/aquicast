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
  const createdDownloads: { href: string; download: string; inBodyOnClick: boolean; removed: boolean }[] = [];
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
    _removed = false;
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
    get firstChild() { return this.children[0] ?? null; }
    constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
    append(...els: any[]) { for (const e of els) { e.parentElement = this; e._removed = false; this.children.push(e); } }
    remove() {
      this._removed = true;
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      const last = createdDownloads.at(-1);
      if (last && this.tagName === 'A' && last.download === this.download) last.removed = true;
    }
    closest(sel: string): FakeEl | null {
      const cls = sel.startsWith('.') ? sel.slice(1) : '';
      let cur: FakeEl | null = this;
      while (cur) {
        if (cls && (cur.className.split(/\s+/).includes(cls) || cur.classList.contains(cls))) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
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
      if (this.tagName === 'A' && this.download) {
        createdDownloads.push({
          href: this.href, download: this.download,
          inBodyOnClick: this.parentElement === fakeDoc.body, removed: false,
        });
      }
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

  fakeDoc.body = new FakeEl('body');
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

const flushMicrotasks = async (n = 12) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------
// 1. Protocol constants, strict clipboard_img validation, header clamping, and helpers
// ---------------------------------------------------------------------------

test('proto v1.1 drop & image-clipboard: constants, strict clipboard_img validation, features, and pure helpers', () => {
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

  // Strict clipboard_img rejections (seq >= 1, non-empty mime, size > 0 <= 16 MiB)
  for (const bad of [
    { t: 'clipboard_img', seq: 0, mime: 'image/png', size: 100 },
    { t: 'clipboard_img', seq: -1, mime: 'image/png', size: 100 },
    { t: 'clipboard_img', seq: 1, mime: '', size: 100 },
    { t: 'clipboard_img', seq: 1, mime: 'image/png', size: 0 },
    { t: 'clipboard_img', seq: 1, mime: 'image/png', size: -5 },
    { t: 'clipboard_img', seq: '5', mime: 'image/png', size: 100 },
    { t: 'clipboard_img', seq: 1, mime: 123, size: 10 },
  ]) {
    assert.equal(validateControlMessage(bad), null, `validate reject ${JSON.stringify(bad)}`);
    assert.equal(parseServerMessage(JSON.stringify(bad)), null, `serverParse reject ${JSON.stringify(bad)}`);
  }
  assert.equal(validateControlMessage({ t: 'clipboard_img', seq: 1, mime: 'image/png', size: MAX_CLIP_IMAGE_BYTES + 1 }), null);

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

  // Audit #3: Long CJK (>= 150 chars), astral emoji, unpaired surrogates, NUL/CRLF, and >256B MIME clamping
  const longCjkPng = buildDropHeaders('t', 1, 0, 0, '中'.repeat(150) + '.png', 'image/png', 0, 1)['X-Cast-Name'];
  assert.ok(longCjkPng.length <= 1024, `CJK .png encoded len ${longCjkPng.length} must be <= 1024`);
  assert.equal(decodeURIComponent(longCjkPng).endsWith('.png'), true);
  assert.equal(decodeURIComponent(longCjkPng), '中'.repeat(113) + '.png');

  const longCjkTxt = buildDropHeaders('t', 1, 0, 0, '文'.repeat(180) + '.txt', 'text/plain', 0, 1)['X-Cast-Name'];
  assert.ok(longCjkTxt.length <= 1024);
  assert.equal(decodeURIComponent(longCjkTxt), '文'.repeat(113) + '.txt');

  const longEmoji = buildDropHeaders('t', 1, 0, 0, '😀'.repeat(100) + '.txt', 'text/plain', 0, 1)['X-Cast-Name'];
  assert.ok(longEmoji.length <= 1024);
  assert.equal(decodeURIComponent(longEmoji), '😀'.repeat(85) + '.txt');

  // Unpaired UTF-16 surrogates never throw URIError and decode cleanly with U+FFFD
  const loneSurr = buildDropHeaders('t', 1, 0, 0, 'bad\uD800mid\uDC00.png', 'image/png', 0, 1)['X-Cast-Name'];
  assert.equal(decodeURIComponent(loneSurr), 'bad\uFFFDmid\uFFFD.png');

  // NUL/CR/LF stripped from X-Cast-Name and X-Cast-Mime; invalid/oversized MIME sanitized
  const ctl = buildDropHeaders('t', 1, 0, 0, 'a\0b\rc\nd.txt', 'image/png\r\n\0', 0, 1);
  assert.equal(ctl['X-Cast-Name'], 'abcd.txt');
  assert.equal(ctl['X-Cast-Mime'], 'image/png');
  assert.equal(buildDropHeaders('t', 1, 0, 0, '\0\r\n', 'not-a-mime', 0, 1)['X-Cast-Name'], 'file');
  assert.equal(buildDropHeaders('t', 1, 0, 0, 'a.txt', 'not-a-mime', 0, 1)['X-Cast-Mime'], '');
  const longMime = buildDropHeaders('t', 1, 0, 0, 'a.txt', 'text/plain; p=' + 'x'.repeat(300), 0, 1)['X-Cast-Mime'];
  assert.equal(longMime.length, 256);
});

// ---------------------------------------------------------------------------
// 2. Browser -> Linux File Drop (B1 wire JSON, .closest('.c'), AbortController, skipped folder)
// ---------------------------------------------------------------------------

test('dom_input file drop: hover/.closest(.c), loc() mapping, B1 staged/delivered/guestDir, AbortController disconnect, limits', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window, fetch: g.fetch };
  const h = makeFakeDom();
  g.document = h.fakeDoc;
  g.window = h.fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts?drop=2');
    const sent: any[] = [];
    const notes: { msg: string; kind: string; ms?: number }[] = [];
    const focusedWins: number[] = [];
    const lay = createLayoutState();
    const vp = { w: 1600, h: 900 };
    applyLayout(lay, makeLayout(1, [
      makeTile(1, 1, true, { w: 800, h: 600, lw: 800, lh: 600 }),
      makeTile(2, 1, false, { w: 800, h: 600, lw: 800, lh: 600 }),
    ]), vp);

    const wsEl = new h.FakeEl('div');
    const col1 = new h.FakeEl('div') as any; col1.className = 'c'; col1._id = 1;
    const cv1 = new h.FakeEl('canvas') as any;
    cv1.rect = { left: 0, top: 0, width: 1600, height: 900 };
    col1.append(cv1); wsEl.append(col1);

    const col2 = new h.FakeEl('div') as any; col2.className = 'c'; col2._id = 2;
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

    const makeDragEv = (type: string, target: any, dt: any = {}, extra: Record<string, any> = {}) => ({
      type, target, clientX: 800, clientY: 450, defaultPrevented: false,
      dataTransfer: { types: ['Files'], files: [], dropEffect: '', ...dt },
      preventDefault() { this.defaultPrevented = true; },
      ...extra,
    });

    // 1. Hover over .c column border (target === col1, NOT canvas) still highlights .c cleanly!
    const overBorder = makeDragEv('dragover', col1);
    wsEl.dispatchEvent(overBorder);
    h.fakeWin.dispatchEvent(overBorder);
    assert.equal(overBorder.defaultPrevented, true);
    assert.equal(overBorder.dataTransfer.dropEffect, 'copy');
    assert.equal(col1.classList.contains('drop'), true);

    // Dragging over topbar hits onWinDrag and clears lingering .drop highlight
    const topbar = new h.FakeEl('div');
    const winOver = makeDragEv('dragover', topbar);
    h.fakeWin.dispatchEvent(winOver);
    assert.equal(winOver.defaultPrevented, true);
    assert.equal(winOver.dataTransfer.dropEffect, 'none');
    assert.equal(col1.classList.contains('drop'), false);

    // Move directly from col1 -> col2 -> leave
    wsEl.dispatchEvent(makeDragEv('dragover', cv1));
    assert.equal(col1.classList.contains('drop'), true);
    wsEl.dispatchEvent(makeDragEv('dragenter', cv2));
    assert.equal(col1.classList.contains('drop'), false);
    assert.equal(col2.classList.contains('drop'), true);
    wsEl.dispatchEvent(makeDragEv('dragleave', cv1, {}, { relatedTarget: cv2 }));
    assert.equal(col2.classList.contains('drop'), true);
    wsEl.dispatchEvent(makeDragEv('dragleave', cv2, {}, { relatedTarget: null }));
    assert.equal(col2.classList.contains('drop'), false);

    // 2. Single-file drop on .c border uses col.firstChild canvas for loc() + B1 delivered/guestDir response
    const calls: { url: string; init: any }[] = [];
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, delivered: true, count: 1, accepted: true, guestDir: '/run/user/0/dnd/cast-1' }),
      };
    };
    const f1 = makeFile('报告 1.pdf', 4096, 'application/pdf');
    wsEl.dispatchEvent(makeDragEv('drop', col1, { files: [f1] }, { clientX: 800, clientY: 450 }));
    await flushMicrotasks();

    assert.deepEqual(focusedWins, [1]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/drop');
    assert.equal(calls[0].init.method, 'POST');
    assert.ok(calls[0].init.signal instanceof AbortSignal, 'POST /drop must pass AbortSignal');
    assert.deepEqual(calls[0].init.headers, {
      Authorization: 'Bearer ' + tok,
      'X-Cast-Win': '1',
      'X-Cast-X': '400',
      'X-Cast-Y': '300',
      'X-Cast-Name': encodeURIComponent('报告 1.pdf'),
      'X-Cast-Mime': 'application/pdf',
      'X-Cast-Count': '1',
    });
    assert.equal(notes.at(-1)?.msg, 'Dropped 1 file(s)');
    assert.equal(notes.at(-1)?.kind, 'ok');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 3. Multi-file sequential batch with B1 staged -> delivered (accepted: false, guestDir)
    calls.length = 0; notes.length = 0;
    let inFlight = 0, maxConcurrent = 0;
    const resolvers: (() => void)[] = [];
    g.fetch = (url: string, init: any) => {
      calls.push({ url, init });
      inFlight++; maxConcurrent = Math.max(maxConcurrent, inFlight);
      const idx = Number(init.headers['X-Cast-Index']);
      return new Promise((resolve) => {
        resolvers.push(() => {
          inFlight--;
          resolve({
            ok: true, status: 200,
            json: async () => (idx < 2
              ? { ok: true, staged: true, index: idx, count: 3 }
              : { ok: true, delivered: true, count: 3, accepted: false, guestDir: '/run/user/0/dnd/cast-batch1' }),
          });
        });
      });
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv2, {
      files: [makeFile('a.txt', 100, 'text/plain'), makeFile('b.png', 200, 'image/png'), makeFile('c.bin', 300, '')],
    }, { clientX: 120, clientY: 240 }));
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(notes.at(-1)?.msg, 'Uploading 1/3…');
    resolvers.shift()!(); await flushMicrotasks();
    assert.equal(calls.length, 2);
    assert.equal(notes.at(-1)?.msg, 'Uploading 2/3…');
    resolvers.shift()!(); await flushMicrotasks();
    assert.equal(calls.length, 3);
    assert.equal(notes.at(-1)?.msg, 'Uploading 3/3…');
    resolvers.shift()!(); await flushMicrotasks();

    assert.equal(maxConcurrent, 1);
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
    assert.equal(notes.at(-1)?.msg, 'Staged at /run/user/0/dnd/cast-batch1');

    // 4. Audit #2: Final response missing delivered:true MUST show error, NOT green "Dropped"
    g.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, staged: true, index: 0, count: 1 }) });
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('half.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(notes.at(-1)?.msg, 'Drop incomplete');
    assert.equal(notes.at(-1)?.kind, 'er');

    // 5. Audit #8: Mixed folder + file drop skips folder, uploads file, appends "(skipped folder)"; throwing webkitGetAsEntry is safe
    calls.length = 0;
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, delivered: true, count: 1, accepted: true, guestDir: '/run/user/0/dnd/cast-mix' }) };
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, {
      items: [
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => makeFile('dir', 0) },
        { kind: 'file', webkitGetAsEntry: () => { throw new Error('boom'); }, getAsFile: () => makeFile('ok.txt', 12, 'text/plain') },
      ],
    }));
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(notes.at(-1)?.msg, 'Dropped 1 file(s) (skipped folder)');
    assert.equal(notes.at(-1)?.kind, 'ok');

    // 6. Audit #5: Mid-upload disconnect aborts AbortSignal, clears persistent toast, ignores AbortError, unblocks next upload
    let abortedSignal: AbortSignal | null = null;
    let rejectInFlight: ((e: any) => void) | null = null;
    notes.length = 0;
    g.fetch = (_url: string, init: any) => {
      abortedSignal = init.signal;
      return new Promise((_res, rej) => { rejectInFlight = rej; });
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('slow.bin', 1024), makeFile('next.bin', 1024)] }));
    await flushMicrotasks();
    assert.equal(notes.at(-1)?.msg, 'Uploading 1/2…');
    assert.equal(abortedSignal!.aborted, false);
    // Window blur MUST NOT abort active upload!
    h.fakeWin.dispatchEvent({ type: 'blur' });
    assert.equal(abortedSignal!.aborted, false);
    // Disconnect -> clearDropState() aborts fetch & clears persistent Uploading toast
    connected = false;
    dom.clearDropState();
    assert.equal(abortedSignal!.aborted, true);
    assert.equal(notes.at(-1)?.msg, '');
    rejectInFlight!(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await flushMicrotasks();
    assert.equal(notes.some((n) => n.kind === 'er'), false, 'AbortError must not show error toast');

    // Reconnect & verify new upload works immediately (dropBusy was cleanly reset!)
    connected = true; tok = '11111111111111111111111111111111';
    calls.length = 0;
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, delivered: true, count: 1, accepted: true, guestDir: '/run/user/0/dnd/cast-r' }) };
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('after.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + tok);
    assert.equal(notes.at(-1)?.msg, 'Dropped 1 file(s)');

    // Audit #5: Token rotation mid-batch stops before uploading file 2 under mismatched session
    calls.length = 0; notes.length = 0;
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      tok = '22222222222222222222222222222222';
      return { ok: true, status: 200, json: async () => ({ ok: true, staged: true, index: 0, count: 2 }) };
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('f1.txt', 10), makeFile('f2.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 1, 'must stop before file 2 when session token changes');
    assert.equal(notes.at(-1)?.msg, '');

    // Audit #5: Target window closed mid-batch stops before file 2
    calls.length = 0; notes.length = 0;
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      applyLayout(lay, makeLayout(2, [makeTile(1, 1, true)]), vp); // remove winId=2
      return { ok: true, status: 200, json: async () => ({ ok: true, staged: true, index: 0, count: 2 }) };
    };
    wsEl.dispatchEvent(makeDragEv('drop', cv2, { files: [makeFile('w1.txt', 10), makeFile('w2.txt', 10)] }));
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(notes.at(-1)?.msg, 'Window closed');
    assert.equal(notes.at(-1)?.kind, 'er');

    // 7. Rejections: >16 files, >128 MiB, >256 MiB, folders-only, text-only, feature off, pointer-locked
    calls.length = 0;
    g.fetch = async (url: string, init: any) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true, delivered: true }) }; };
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: Array.from({ length: 17 }, (_, i) => makeFile(`f${i}.txt`, 10)) }));
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('big.bin', MAX_DROP_FILE_BYTES + 1)] }));
    wsEl.dispatchEvent(makeDragEv('drop', cv1, {
      files: [makeFile('1.bin', 100 * 1024 * 1024), makeFile('2.bin', 100 * 1024 * 1024), makeFile('3.bin', 60 * 1024 * 1024)],
    }));
    wsEl.dispatchEvent(makeDragEv('drop', cv1, {
      items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => makeFile('folder', 0) }],
    }));
    const textDrop = makeDragEv('drop', cv1, { types: ['text/plain'], files: [] });
    wsEl.dispatchEvent(textDrop);
    assert.equal(textDrop.defaultPrevented, true);

    features.delete('file-drop');
    wsEl.dispatchEvent(makeDragEv('dragover', cv1));
    assert.equal(col1.classList.contains('drop'), false);
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('nope.txt', 10)] }));
    features.add('file-drop');

    h.fakeDoc.pointerLockElement = cv1;
    h.fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    wsEl.dispatchEvent(makeDragEv('drop', cv1, { files: [makeFile('locked.txt', 10)] }));
    h.fakeDoc.exitPointerLock();
    await flushMicrotasks();
    assert.equal(calls.length, 0);
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 3. Browser -> Linux Image Clipboard (single-pass read(), Ctrl+V anywhere in Paste modal, clear stale Copy*)
// ---------------------------------------------------------------------------

test('dom_input image paste: window paste, single-pass clipboard.read() (Safari/FF), modal Ctrl+V anywhere, clears stale Copy* badge', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window, fetch: g.fetch };
  const h = makeFakeDom();
  g.document = h.fakeDoc;
  g.window = h.fakeWin;

  try {
    const dom = await import('../platform/dom_input.ts?paste=2');
    const sent: any[] = [];
    const notes: { msg: string; kind: string }[] = [];
    const clipStates: any[] = [];
    const lay = createLayoutState();
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true)]), { w: 1280, h: 720 });

    const wsEl = new h.FakeEl('div');
    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const modalEl = new h.FakeEl('div') as any; modalEl.hidden = true;
    const tok = 'abcdef0123456789abcdef0123456789';
    const features = new Set(['image-clipboard']);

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
      onClipState: (img) => clipStates.push(img),
      modalEl,
    });

    const calls: { url: string; init: any }[] = [];
    g.fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, mime: 'image/png', bytes: 122880 }) };
    };

    // 1. Direct window 'paste' with image/* POSTs /clip/image AND clears stale Copy* badge (Audit #9)
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 3, mime: 'image/png', size: 4096 });
    assert.equal(dom.getRemoteClipImg()?.seq, 3);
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
    assert.deepEqual(calls[0].init.headers, { Authorization: 'Bearer ' + tok, 'Content-Type': 'image/png' });
    assert.equal(notes.at(-1)?.msg, 'Pasted image (120 KB)');
    assert.equal(dom.getRemoteClipImg(), null, 'uploadClipImage success must clear stale Copy* badge');
    assert.equal(clipStates.at(-1), null);

    // Oversized image rejected client-side; empty MIME -> application/octet-stream
    calls.length = 0;
    assert.equal(await dom.uploadClipImage(makeFile('huge.png', MAX_CLIP_IMAGE_BYTES + 1, 'image/png')), false);
    assert.equal(calls.length, 0);
    assert.equal(await dom.uploadClipImage(makeFile('raw.img', 1024, '')), true);
    assert.equal(calls[0].init.headers['Content-Type'], 'application/octet-stream');

    // 2. Audit #4: SecureContext Paste with text/plain in clipboard.read() sends it on first pass WITHOUT calling readText()!
    calls.length = 0; sent.length = 0;
    h.fakeWin.isSecureContext = true;
    let readTextCalls = 0;
    h.fakeWin.navigator = {
      clipboard: {
        read: async () => [{ types: ['text/plain'], getType: async () => new Blob(['safari-text']) }],
        readText: async () => { readTextCalls++; return 'should-not-be-called'; },
      },
    };
    await dom.pasteClipboard();
    assert.equal(readTextCalls, 0, 'must NOT call readText() after clipboard.read() already succeeded');
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'safari-text', seq: 1 }]);

    // When clipboard.read() has BOTH text/plain (item 0) and image/png (item 1), image still takes precedence!
    calls.length = 0; sent.length = 0;
    const scBlob = new Blob([new Uint8Array(2048)], { type: 'image/png' });
    h.fakeWin.navigator.clipboard.read = async () => [
      { types: ['text/plain'], getType: async () => new Blob(['secondary-text']) },
      { types: ['image/webp', 'image/png'], getType: async (m: string) => (m === 'image/png' ? scBlob : new Blob([])) },
    ];
    await dom.pasteClipboard();
    assert.equal(calls.length, 1);
    assert.equal(sent.length, 0);
    assert.equal(readTextCalls, 0);

    // When clipboard.read() throws, falls back to readText(); if readText() also fails, opens Paste modal
    h.fakeWin.navigator.clipboard.read = async () => { throw new Error('not supported'); };
    h.fakeWin.navigator.clipboard.readText = async () => { readTextCalls++; return 'fallback-readText'; };
    await dom.pasteClipboard();
    assert.equal(readTextCalls, 1);
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'fallback-readText', seq: 2 }]);

    h.fakeWin.navigator.clipboard.readText = async () => { throw new Error('denied'); };
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    dom.closeModal();

    // 3. Audit #7: Plain HTTP Paste modal handles Ctrl+V ANYWHERE in modal via unified window 'paste' listener!
    h.fakeWin.isSecureContext = false;
    await dom.pasteClipboard();
    assert.equal(dom.isModalOpen(), true);
    const ta = h.findAll(modalEl, (e) => e.tagName === 'TEXTAREA')[0];
    assert.equal(h.fakeDoc.activeElement, ta);

    // Ctrl+V keydown not swallowed while modal is open
    let keyPrevented = false;
    h.fakeWin.dispatchEvent({
      type: 'keydown', code: 'KeyV', key: 'v', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 1, preventDefault() { keyPrevented = true; }, getModifierState: () => false,
    });
    assert.equal(keyPrevented, false);

    // Paste event targeting modal header (NOT textarea!) STILL uploads image once and closes modal
    calls.length = 0;
    const modalImg = makeFile('clip.webp', 4096, 'image/webp');
    let pPrev = false;
    h.fakeWin.dispatchEvent({
      type: 'paste', target: modalEl,
      clipboardData: { items: [{ kind: 'file', type: 'image/webp', getAsFile: () => modalImg }], getData: () => '' },
      preventDefault() { pPrev = true; },
    });
    await flushMicrotasks();
    assert.equal(pPrev, true);
    assert.equal(dom.isModalOpen(), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers['Content-Type'], 'image/webp');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Paste text via window 'paste' while Paste modal open
    sent.length = 0;
    await dom.pasteClipboard();
    h.fakeWin.dispatchEvent({
      type: 'paste', target: modalEl,
      clipboardData: { items: [], getData: () => 'lan-pasted-text' },
      preventDefault() {},
    });
    assert.equal(dom.isModalOpen(), false);
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'lan-pasted-text', seq: 3 }]);

    // Send button + file picker + Escape + backdrop click
    sent.length = 0;
    await dom.pasteClipboard();
    const ta2 = h.findAll(modalEl, (e) => e.tagName === 'TEXTAREA')[0];
    ta2.value = 'typed-in-modal';
    h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Send')[0].click();
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'typed-in-modal', seq: 4 }]);

    calls.length = 0;
    await dom.pasteClipboard();
    const fi = h.findAll(modalEl, (e) => e.tagName === 'INPUT' && e.type === 'file')[0];
    fi.files = [makeFile('pick.jpg', 8192, 'image/jpeg')];
    fi.dispatchEvent({ type: 'change', target: fi });
    await flushMicrotasks();
    assert.equal(dom.isModalOpen(), false);
    assert.equal(calls.length, 1);

    sent.length = 0;
    await dom.pasteClipboard();
    h.fakeWin.dispatchEvent({
      type: 'keydown', code: 'Escape', key: 'Escape', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
      isComposing: false, timeStamp: 2, preventDefault() {}, getModifierState: () => false,
    });
    assert.equal(dom.isModalOpen(), false);
    assert.equal(sent.length, 0);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    await dom.pasteClipboard();
    modalEl.dispatchEvent({ type: 'click', target: modalEl });
    assert.equal(dom.isModalOpen(), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);
  } finally {
    Object.assign(g, orig);
  }
});

// ---------------------------------------------------------------------------
// 4. Linux -> Browser Image Clipboard (CRITICAL #1 sync ClipboardItem(Promise), 404 clear, disconnect guard, body append/remove)
// ---------------------------------------------------------------------------

test('dom_input remote image clipboard: sync ClipboardItem(Promise<Blob>) activation, 404 clears badge, disconnect guard, Download DOM attach/remove', async () => {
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
    const dom = await import('../platform/dom_input.ts?copy=2');
    const lay = createLayoutState();
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true)]), { w: 1280, h: 720 });
    const wsEl = new h.FakeEl('div');
    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const modalEl = new h.FakeEl('div') as any; modalEl.hidden = true;
    let connected = true;
    const tok = 'fedcba9876543210fedcba9876543210';

    const clipStates: any[] = [];
    const notes: { msg: string; kind: string }[] = [];

    dom.initInput(
      () => {}, lay, () => {}, () => dom.isModalOpen(),
      () => {}, () => {}, wsEl as any, imeEl, barEl, () => {},
    );
    dom.initTransfer({
      getToken: () => tok,
      isConnected: () => connected,
      hasFeature: () => true,
      onNotify: (msg, kind = '') => notes.push({ msg, kind }),
      onClipState: (img) => clipStates.push(img),
      modalEl,
    });

    // 1. CRITICAL #1: clipboard.write([new ClipboardItem({ 'image/png': Promise<Blob> })]) is called SYNCHRONOUSLY before fetch resolves!
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 5, mime: 'image/jpeg', size: 184320 });
    const fetchCalls: { url: string; init: any }[] = [];
    let resolveFetch!: (v: any) => void;
    g.fetch = (url: string, init: any) => {
      fetchCalls.push({ url, init });
      return new Promise((res) => { resolveFetch = res; });
    };
    let bitmapClosed = false;
    g.createImageBitmap = async () => ({ width: 320, height: 240, close() { bitmapClosed = true; } });
    const writtenItems: any[] = [];
    g.ClipboardItem = class FakeClipboardItem {
      data: Record<string, any>;
      constructor(d: Record<string, any>) { this.data = d; }
    };
    let writeCalledSync = false;
    h.fakeWin.isSecureContext = true;
    h.fakeWin.navigator = {
      clipboard: {
        write: (items: any[]) => {
          writeCalledSync = true;
          writtenItems.push(...items);
          return Promise.resolve(items[0].data['image/png']).then(() => {});
        },
      },
    };

    const copyP = dom.copyClipboard() as Promise<void>;
    assert.equal(writeCalledSync, true, 'navigator.clipboard.write MUST be called synchronously within click gesture');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/clip/image?seq=5');
    assert.equal(fetchCalls[0].url.includes('token'), false);
    assert.deepEqual(fetchCalls[0].init.headers, { Authorization: 'Bearer ' + tok });
    assert.equal(typeof writtenItems[0].data['image/png']?.then, 'function', 'ClipboardItem receives Promise<Blob>');

    resolveFetch({ ok: true, status: 200, blob: async () => new Blob(['fake-jpeg'], { type: 'image/jpeg' }) });
    await copyP;
    const resolvedPng = await writtenItems[0].data['image/png'];
    assert.equal(resolvedPng.type, 'image/png');
    assert.equal(h.getCanvasDrawCalls(), 1);
    assert.equal(bitmapClosed, true);
    assert.equal(notes.at(-1)?.msg, 'Copied image');
    assert.equal(dom.isModalOpen(), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 1b. PNG passthrough skips canvas draw
    const drawsBefore = h.getCanvasDrawCalls();
    g.fetch = async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 200, blob: async () => new Blob(['raw-png'], { type: 'image/png' }) };
    };
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 8, mime: 'image/png', size: 1024 });
    await dom.copyClipboard();
    assert.equal(h.getCanvasDrawCalls(), drawsBefore);
    assert.equal((await writtenItems.at(-1).data['image/png']).type, 'image/png');

    // 2. Audit #1 & #9: 404 clears stale Copy* badge and produces zero unhandled rejections
    g.fetch = async () => ({ ok: false, status: 404 });
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), false);
    assert.equal(dom.getRemoteClipImg(), null, '404 must clear stale Copy* badge');
    assert.equal(clipStates.at(-1), null);
    assert.equal(notes.at(-1)?.msg, 'Image expired');
    assert.equal(notes.at(-1)?.kind, 'er');

    // 3. Audit #1: Disconnect while fetch in-flight must NOT pop preview modal over auth screen!
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 9, mime: 'image/jpeg', size: 1000 });
    h.fakeWin.isSecureContext = false;
    g.fetch = () => new Promise((res) => { resolveFetch = res; });
    const staleCopyP = dom.copyClipboard() as Promise<void>;
    connected = false;
    dom.clearRemoteClipboardImg();
    resolveFetch({ ok: true, status: 200, blob: async () => new Blob(['late'], { type: 'image/jpeg' }) });
    await staleCopyP;
    assert.equal(dom.isModalOpen(), false, 'must NOT open preview modal after disconnect');
    connected = true;

    // 4. SecureContext write() rejection falls back to Image Preview modal; plain HTTP Download appends/clicks/removes <a>
    dom.onRemoteClipboardImg({ t: 'clipboard_img', seq: 10, mime: 'image/jpeg', size: 184320 });
    g.fetch = async () => ({ ok: true, status: 200, blob: async () => new Blob(['fake-jpeg'], { type: 'image/jpeg' }) });
    h.fakeWin.isSecureContext = true;
    h.fakeWin.navigator.clipboard.write = async () => { throw new Error('denied'); };
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), true);
    dom.closeModal();
    assert.deepEqual(revokedUrls, [createdUrls[0]]);

    h.fakeWin.isSecureContext = false;
    await dom.copyClipboard();
    assert.equal(dom.isModalOpen(), true);
    const imgEl = h.findAll(modalEl, (e) => e.tagName === 'IMG')[0];
    assert.equal(imgEl.src, createdUrls[1]);
    const dlBtn = h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Download')[0];
    dlBtn.click();
    assert.deepEqual(h.getDownloads().at(-1), {
      href: createdUrls[1], download: 'clipboard.jpg', inBodyOnClick: true, removed: true,
    });
    h.findAll(modalEl, (e) => e.tagName === 'BUTTON' && e.textContent === 'Close')[0].click();
    assert.equal(dom.isModalOpen(), false);
    assert.deepEqual(revokedUrls, [createdUrls[0], createdUrls[1]]);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 5. Text clipboard supersedes clipboard_img
    dom.onRemoteClipboard({ t: 'clipboard', text: 'plain-text-again', seq: 11 });
    assert.equal(clipStates.at(-1), null);
    assert.equal(dom.getRemoteClipImg(), null);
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
// 5. Template, Build & Main wiring smoke checks
// ---------------------------------------------------------------------------

test('template.html, build.sh, dom_input.ts & main.ts: wiring, reserve-props, no _mb expando, drawer/drop cleanup', () => {
  const html = fs.readFileSync(new URL('../template.html', import.meta.url), 'utf8');
  assert.match(html, /<div id=nt hidden><\/div>/);
  assert.match(html, /<div id=md hidden><\/div>/);
  assert.match(html, /\.c\.drop::after/);
  assert.match(html, /\.prv\{/);

  const buildSh = fs.readFileSync(new URL('../build.sh', import.meta.url), 'utf8');
  assert.match(buildSh, /--reserve-props='\^\(id\|is\|at\)\$'/);
  assert.match(buildSh, /gzip -9nc/);

  const domSrc = fs.readFileSync(new URL('../platform/dom_input.ts', import.meta.url), 'utf8');
  assert.equal(domSrc.includes('._mb'), false, 'must not attach mangled _mb DOM expando');

  const mainSrc = fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
  assert.match(mainSrc, /msg\.t === 'clipboard_img'/);
  assert.match(mainSrc, /onRemoteClipboardImg\(msg\)/);
  assert.match(mainSrc, /isInputBlocked = \(\) => .*isModalOpen\(\)/);
  assert.match(mainSrc, /initTransfer\(\{/);
  assert.match(mainSrc, /clearDropState\(\).*clearRemoteClipboardImg\(\).*closeModal\(false\)/);
  assert.match(mainSrc, /classList\.contains\('drop'\)\)\s*clearDropState\(false\)/);
  assert.match(mainSrc, /hideDrawer = \(\) => \{[^}]*drPanel\._clr\(\)/);
  assert.match(mainSrc, /Copy image \(\$\{formatBytes/);
});
