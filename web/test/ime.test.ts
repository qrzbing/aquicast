import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyLayout, createLayoutState, focusWindow } from '../core/layout.ts';
import type { LayoutMsg, LayoutTile } from '../core/proto.ts';

const makeTile = (winId: number, streamId = 1, focused = false, ptrLocked = false): LayoutTile => ({
  winId, streamId,
  x: 0, y: 0, w: 640, h: 480,
  lw: 640, lh: 480, scale: 1,
  title: `win-${winId}`, appId: `app-${winId}`, parentWinId: 0, focused, imeActive: true, ptrLocked,
});

const makeLayout = (epoch: number, tiles: LayoutTile[]): LayoutMsg => ({
  t: 'layout', epoch, gutter: 64,
  streams: [{ id: 1, codec: 'avc1.640033', w: 1280, h: 720, fps: 60 }],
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

function makeHarness(coarseOnly = false) {
  const g = globalThis as any;
  const fakeDoc = new FakeTarget() as any;
  fakeDoc.pointerLockElement = null;
  fakeDoc.activeElement = null;
  fakeDoc.hidden = false;
  let execCopyCalls = 0;
  let lastCopiedText = '';

  class FakeEl extends FakeTarget {
    tagName: string;
    parentElement: any = null;
    children: any[] = [];
    classList = (() => {
      const s = new Set<string>();
      return {
        toggle(c: string, v?: boolean) { const on = v ?? !s.has(c); on ? s.add(c) : s.delete(c); return on; },
        contains(c: string) { return s.has(c); },
      };
    })();
    style: Record<string, string> = { left: '0px', top: '0px' };
    textContent = '';
    value = '';
    selectionStart = 0;
    selectionEnd = 0;
    width = 640;
    height = 480;
    onclick: any = null;
    focusCalls: any[] = [];
    focusPosSnapshots: { left: string; top: string }[] = [];
    blurCalls = 0;
    onBlurHook: (() => void) | null = null;
    constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
    append(...els: any[]) { for (const e of els) { e.parentElement = this; this.children.push(e); } }
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 480 }; }
    setPointerCapture() {}
    focus(opts?: any) {
      this.focusCalls.push(opts);
      this.focusPosSnapshots.push({ left: this.style.left, top: this.style.top });
      fakeDoc.activeElement = this;
    }
    blur() {
      this.blurCalls++;
      this.onBlurHook?.();
      if (fakeDoc.activeElement === this) {
        fakeDoc.activeElement = null;
        this.dispatchEvent({ type: 'blur', target: this });
      }
    }
    select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
    setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = Math.min(b, this.value.length); }
  }

  fakeDoc.createElement = (tag: string) => new FakeEl(tag);
  fakeDoc.execCommand = (cmd: string) => {
    if (cmd === 'copy') {
      execCopyCalls++;
      const ae = fakeDoc.activeElement;
      let prevented = false;
      ae?.dispatchEvent({ type: 'copy', target: ae, preventDefault() { prevented = true; } });
      if (!prevented) lastCopiedText = ae?.value ?? '';
      return !prevented;
    }
    return false;
  };
  fakeDoc.exitPointerLock = () => {
    if (fakeDoc.pointerLockElement) {
      fakeDoc.pointerLockElement = null;
      fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
    }
  };

  const fakeWin = new FakeTarget() as any;
  fakeWin.isSecureContext = false;
  fakeWin.innerWidth = 1280;
  fakeWin.innerHeight = 720;
  fakeWin.matchMedia = (q: string) => ({ matches: coarseOnly && q.includes('coarse') });

  g.document = fakeDoc;
  g.window = fakeWin;

  return {
    fakeDoc, fakeWin, FakeEl,
    getExecCopyCalls: () => execCopyCalls,
    getLastCopiedText: () => lastCopiedText,
  };
}

test('template.html: #i uses 1x1 fixed opacity:0 pointer-events:none instead of off-screen -9em', () => {
  const html = fs.readFileSync(new URL('../template.html', import.meta.url), 'utf8');
  assert.equal(html.includes('-9em'), false, 'off-screen -9em positioning must be removed');
  assert.match(html, /#i\{[^}]*position:fixed/);
  assert.match(html, /#i\{[^}]*width:1px/);
  assert.match(html, /#i\{[^}]*height:1px/);
  assert.match(html, /#i\{[^}]*opacity:0/);
  assert.match(html, /#i\{[^}]*pointer-events:none/);
  assert.match(html, /#i\{[^}]*overflow:hidden/);
  assert.match(html, /#i\{[^}]*resize:none/);
  assert.match(html, /#i\{[^}]*font-size:16px/);
  assert.match(html, /<textarea id=i[^>]*autocomplete=off/);
});

test('dom_input IME: focus lifecycle, positioning, Windows MS Pinyin state machine, orphan keyup, UTF-8 cursor, punctuation, shortcuts, clipboard', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window };
  const h = makeHarness(false);

  try {
    const dom = await import('../platform/dom_input.ts');
    const sent: any[] = [];
    const lay = createLayoutState();
    const vp = { w: 1280, h: 720 };
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true, false), makeTile(2, 1, false, true)]), vp);

    const wsEl = new h.FakeEl('div');
    const col1 = new h.FakeEl('div') as any; col1._id = 1;
    const cv1 = new h.FakeEl('canvas') as any;
    col1.append(cv1); wsEl.append(col1);

    const col2 = new h.FakeEl('div') as any; col2._id = 2;
    const cv2 = new h.FakeEl('canvas') as any;
    cv2.requestPointerLock = () => {
      h.fakeDoc.pointerLockElement = cv2;
      h.fakeDoc.dispatchEvent({ type: 'pointerlockchange' });
      return Promise.resolve();
    };
    col2.append(cv2); wsEl.append(col2);

    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    let blocked = false;
    const navDeltas: number[] = [];

    dom.initInput(
      (m) => sent.push(m),
      lay,
      (id) => { focusWindow(lay, id, vp); },
      () => blocked,
      (d) => navDeltas.push(d),
      () => {},
      wsEl as any,
      imeEl,
      barEl,
      () => {},
    );

    const firePtr = (target: any, type: string, props: Record<string, any> = {}) => {
      let prevented = false;
      const ev = {
        type, target, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1,
        clientX: 300, clientY: 200, movementX: 0, movementY: 0, timeStamp: 50,
        preventDefault() { prevented = true; },
        ...props,
      };
      if (type === 'pointerdown') h.fakeDoc.dispatchEvent(ev);
      wsEl.dispatchEvent(ev);
      return prevented;
    };

    const fireKey = (type: 'keydown' | 'keyup', props: Record<string, any> = {}) => {
      let prevented = false;
      h.fakeWin.dispatchEvent({
        type, key: 'a', code: 'KeyA', keyCode: 65, isComposing: false,
        altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
        timeStamp: 100,
        preventDefault() { prevented = true; },
        getModifierState: () => false,
        ...props,
      });
      return prevented;
    };

    // -----------------------------------------------------------------------
    // 1. Desktop click focuses & positions #i (clamped to viewport)
    // -----------------------------------------------------------------------
    firePtr(cv1, 'pointerdown', { pointerType: 'mouse', clientX: 412.6, clientY: 285.2 });
    assert.equal(h.fakeDoc.activeElement, imeEl);
    assert.deepEqual(imeEl.focusCalls.at(-1), { preventScroll: true });
    assert.equal(imeEl.style.left, '413px');
    assert.equal(imeEl.style.top, '285px');
    assert.equal(sent.at(-1)?.t, 'pointer');
    assert.equal(sent.at(-1)?.op, 'down');

    // Out-of-bounds clamping to [0, innerWidth - 1] x [0, innerHeight - 1]
    firePtr(cv1, 'pointerdown', { pointerType: 'mouse', clientX: -25, clientY: 9999 });
    assert.equal(imeEl.style.left, '0px');
    assert.equal(imeEl.style.top, '719px');
    firePtr(cv1, 'pointerdown', { pointerType: 'pen', clientX: 5000, clientY: -5 });
    assert.equal(imeEl.style.left, '1279px');
    assert.equal(imeEl.style.top, '0px');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // -----------------------------------------------------------------------
    // 2. Touch tap does NOT auto-focus #i (blurs active element instead)
    // -----------------------------------------------------------------------
    const focusCountBeforeTouch = imeEl.focusCalls.length;
    firePtr(cv1, 'pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 150, clientY: 150 });
    assert.equal(h.fakeDoc.activeElement, null);
    assert.equal(imeEl.focusCalls.length, focusCountBeforeTouch);
    assert.equal(dom.isTouchInput(), true);
    // Passive focusIme() does not steal focus / pop soft keyboard on touch
    dom.focusIme();
    assert.equal(h.fakeDoc.activeElement, null);
    // Explicit toolbar IME button force-focuses #i on touch
    dom.focusIme(true);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Switch back to mouse interaction
    firePtr(cv1, 'pointerdown', { pointerType: 'mouse', clientX: 250, clientY: 180 });
    assert.equal(dom.isTouchInput(), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // -----------------------------------------------------------------------
    // 3. Pointer Lock blurs #i on enter and restores #i on exit (desktop)
    // -----------------------------------------------------------------------
    sent.length = 0;
    firePtr(cv2, 'pointerdown', { pointerType: 'mouse', clientX: 100, clientY: 100 });
    assert.equal(dom.getLockedWinId(), 2);
    assert.equal(h.fakeDoc.activeElement, null, '#i must be blurred while pointer-locked');
    // focusIme() must remain no-op while pointer-locked
    dom.focusIme();
    assert.equal(h.fakeDoc.activeElement, null);
    // Exit Pointer Lock -> restores #i focus on desktop when unblocked
    h.fakeDoc.exitPointerLock();
    assert.equal(dom.getLockedWinId(), 0);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Exiting Pointer Lock while modal is open (blocked) or tab hidden must NOT focus #i
    dom.requestWinPointerLock(cv2, 2);
    assert.equal(h.fakeDoc.activeElement, null);
    blocked = true;
    h.fakeDoc.exitPointerLock();
    assert.equal(h.fakeDoc.activeElement, null);
    blocked = false;

    dom.requestWinPointerLock(cv2, 2);
    h.fakeDoc.hidden = true;
    h.fakeDoc.exitPointerLock();
    assert.equal(h.fakeDoc.activeElement, null);
    h.fakeDoc.hidden = false;

    // Window focus restores #i on desktop, and blurIme clears focus for modals
    dom.blurIme();
    assert.equal(h.fakeDoc.activeElement, null);
    h.fakeWin.dispatchEvent({ type: 'focus' });
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Refocus window 1 for IME tests
    firePtr(cv1, 'pointerdown', { pointerType: 'mouse', clientX: 300, clientY: 200 });
    sent.length = 0;

    // -----------------------------------------------------------------------
    // 4. Windows Chrome + MS Pinyin full composition, UTF-8 byte cursor,
    //    no duplicate commit on insertFromComposition / insertCompositionText,
    //    and orphan keyup suppression
    // -----------------------------------------------------------------------
    // First letter 'n': Process / keyCode 229 with isComposing: false!
    assert.equal(fireKey('keydown', { key: 'Process', code: 'KeyN', keyCode: 229, isComposing: false }), false);
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    // Stale imeEl.value (Chrome fires compositionupdate before updating textarea.value)
    imeEl.value = '';
    imeEl.selectionStart = 0;
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'n' });
    imeEl.value = 'n';
    imeEl.selectionStart = 1;
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', data: 'n', isComposing: true });
    assert.equal(imeEl.value, 'n', 'input during composition must not clear textarea.value');
    assert.equal(fireKey('keyup', { key: 'n', code: 'KeyN', keyCode: 78, isComposing: true }), false);

    // Chinese preedit with stale value -> UTF-8 byte length (2 chars = 6 bytes, NOT 2)
    imeEl.value = 'ni';
    imeEl.selectionStart = 2;
    imeEl.dispatchEvent({ type: 'compositionupdate', data: '你好' });

    // Chinese preedit with synced value and caret mid-preedit -> UTF-8 byte offset up to selectionStart
    imeEl.value = '你好世界';
    imeEl.selectionStart = 2; // after '你好' = 6 bytes
    imeEl.dispatchEvent({ type: 'compositionupdate', data: '你好世界' });

    // Astral emoji / 4-byte UTF-8 preedit cursor calculation
    imeEl.value = 'a😀b';
    imeEl.selectionStart = 3; // 'a' (1B) + '😀' (2 UTF-16 units, 4B) = 5 UTF-8 bytes
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'a😀b' });

    // Commit with Space (Process/229 keydown, compositionend, trailing Safari insertFromComposition & Firefox insertCompositionText, orphan Space keyup)
    assert.equal(fireKey('keydown', { key: 'Process', code: 'Space', keyCode: 229, isComposing: true }), false);
    imeEl.value = '你好';
    imeEl.dispatchEvent({ type: 'compositionend', data: '你好' });
    assert.equal(imeEl.value, '');
    // Simulate Safari/Chrome post-compositionend input events (even if value were somehow non-empty)
    imeEl.value = '你好';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertFromComposition', data: '你好', isComposing: false });
    assert.equal(imeEl.value, '');
    imeEl.value = '你好';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', data: '你好', isComposing: false });
    assert.equal(imeEl.value, '');
    // Orphan Space keyup after compositionend (isComposing is now false!) MUST NOT emit evdev keyup
    assert.equal(fireKey('keyup', { key: ' ', code: 'Space', keyCode: 32, isComposing: false }), false);

    assert.equal(sent.filter((m) => m.t === 'key').length, 0, 'IME keys & orphan keyups must emit zero evdev key messages');
    assert.deepEqual(sent, [
      { t: 'ime', winId: 1, commit: '', preedit: 'n', cursor: 1, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: '你好', cursor: 6, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: '你好世界', cursor: 6, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: 'a😀b', cursor: 5, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '你好', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);

    // -----------------------------------------------------------------------
    // 5. Commit followed immediately by punctuation (nihao, -> '你好' then '，')
    // -----------------------------------------------------------------------
    sent.length = 0;
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'nihao' });
    imeEl.value = '你好';
    imeEl.dispatchEvent({ type: 'compositionend', data: '你好' });
    imeEl.value = '，';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertText', data: '，', isComposing: false });
    assert.deepEqual(sent.filter((m) => m.commit), [
      { t: 'ime', winId: 1, commit: '你好', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '，', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);

    // -----------------------------------------------------------------------
    // 6. Composition cancel (Escape / backspace all pinyin -> data: '') clears preedit
    // -----------------------------------------------------------------------
    sent.length = 0;
    assert.equal(fireKey('keydown', { key: 'Process', code: 'KeyN', keyCode: 229, isComposing: false }), false);
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'ni' });
    assert.equal(fireKey('keydown', { key: 'Process', code: 'Escape', keyCode: 229, isComposing: true }), false);
    imeEl.value = '';
    imeEl.dispatchEvent({ type: 'compositionend', data: '' });
    // Post-cancel deleteCompositionText must NOT trigger delBefore: 1
    imeEl.dispatchEvent({ type: 'input', inputType: 'deleteCompositionText', data: null, isComposing: false });
    assert.equal(fireKey('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, isComposing: false }), false);
    assert.deepEqual(sent, [
      { t: 'ime', winId: 1, commit: '', preedit: 'ni', cursor: 2, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);

    // Unexpected blur mid-composition (without compositionend) also clears comp & Wayland preedit
    sent.length = 0;
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'zhong' });
    imeEl.blur();
    assert.deepEqual(sent.at(-1), { t: 'ime', winId: 1, commit: '', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 });
    h.fakeWin.dispatchEvent({ type: 'focus' });

    // -----------------------------------------------------------------------
    // 7. Standalone Chinese punctuation (no compositionstart!) + Shift+Slash ('？')
    //    and Safari keyCode === 229 pass-through + direct deleteContentBackward
    // -----------------------------------------------------------------------
    sent.length = 0;
    for (const [code, ch] of [['Comma', '，'], ['Period', '。'], ['BracketLeft', '《'], ['Backslash', '、'], ['Digit6', '……']] as const) {
      assert.equal(fireKey('keydown', { key: 'Process', code, keyCode: 229, isComposing: false }), false);
      imeEl.value = ch;
      imeEl.dispatchEvent({ type: 'input', inputType: 'insertText', data: ch, isComposing: false });
      assert.equal(imeEl.value, '');
      assert.equal(fireKey('keyup', { key: ch, code, keyCode: 188, isComposing: false }), false);
    }
    assert.equal(sent.filter((m) => m.t === 'key').length, 0);
    assert.deepEqual(sent.map((m) => m.commit), ['，', '。', '《', '、', '……']);

    // Shift + / -> '？': ShiftLeft down IS tracked & released cleanly; Slash Process/229 & orphan keyup are suppressed!
    sent.length = 0;
    assert.equal(fireKey('keydown', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: true }), true);
    assert.equal(fireKey('keydown', { key: 'Process', code: 'Slash', keyCode: 229, shiftKey: true, isComposing: false }), false);
    imeEl.value = '？';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertText', data: '？', isComposing: false });
    assert.equal(fireKey('keyup', { key: '?', code: 'Slash', keyCode: 191, shiftKey: true, isComposing: false }), false);
    assert.equal(fireKey('keyup', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: false }), true);
    assert.deepEqual(sent, [
      { t: 'key', winId: 1, code: 42, down: true, mods: 1, locked: 0, ts: 100 },
      { t: 'ime', winId: 1, commit: '？', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
      { t: 'key', winId: 1, code: 42, down: false, mods: 0, locked: 0, ts: 100 },
    ]);

    // Shift released mid-composition: must still release Shift in Wayland without preventDefault
    sent.length = 0;
    assert.equal(fireKey('keydown', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: true }), true);
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    assert.equal(fireKey('keyup', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: false }), false);
    imeEl.dispatchEvent({ type: 'compositionend', data: '' });
    assert.deepEqual(sent.filter((m) => m.t === 'key'), [
      { t: 'key', winId: 1, code: 42, down: true, mods: 1, locked: 0, ts: 100 },
      { t: 'key', winId: 1, code: 42, down: false, mods: 0, locked: 0, ts: 100 },
    ]);

    // Canvas click mid-composition clears stale preedit before pointerdown and repositions #i
    sent.length = 0;
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'ce' });
    firePtr(cv1, 'pointerdown', { pointerType: 'mouse', clientX: 520, clientY: 310 });
    assert.deepEqual(sent.filter((m) => m.t === 'ime'), [
      { t: 'ime', winId: 1, commit: '', preedit: 'ce', cursor: 2, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);
    assert.equal(sent.at(-1)?.t, 'pointer');
    assert.equal(imeEl.style.left, '520px');
    assert.equal(imeEl.style.top, '310px');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // Safari style: key !== 'Process' but keyCode === 229
    sent.length = 0;
    assert.equal(fireKey('keydown', { key: 'n', code: 'KeyN', keyCode: 229, isComposing: false }), false);
    assert.equal(fireKey('keyup', { key: 'n', code: 'KeyN', keyCode: 78, isComposing: false }), false);
    assert.equal(sent.length, 0);

    // Direct mobile deleteContentBackward when !comp
    imeEl.value = '';
    imeEl.dispatchEvent({ type: 'input', inputType: 'deleteContentBackward', data: null, isComposing: false });
    assert.deepEqual(sent, [{ t: 'ime', winId: 1, commit: '', preedit: '', cursor: 0, delBefore: 1, delAfter: 0 }]);

    // -----------------------------------------------------------------------
    // 8. Normal non-IME keys & shortcuts while #i is focused MUST preventDefault
    //    and forward evdev keys
    // -----------------------------------------------------------------------
    sent.length = 0;
    const cases: [string, string, number, Record<string, any>][] = [
      ['KeyA', 'a', 30, {}],
      ['KeyS', 's', 31, { ctrlKey: true }],
      ['KeyC', 'c', 46, { ctrlKey: true }],
      ['KeyV', 'v', 47, { ctrlKey: true }],
      ['KeyA', 'a', 30, { ctrlKey: true }],
      ['Backspace', 'Backspace', 14, {}],
      ['Enter', 'Enter', 28, {}],
      ['Tab', 'Tab', 15, {}],
      ['ArrowLeft', 'ArrowLeft', 105, {}],
      ['Escape', 'Escape', 1, {}],
    ];
    for (const [code, key, evdev, mods] of cases) {
      assert.equal(fireKey('keydown', { code, key, keyCode: 65, ...mods }), true, `keydown preventDefault for ${code}`);
      assert.equal(fireKey('keyup', { code, key, keyCode: 65, ...mods }), true, `keyup preventDefault for ${code}`);
      assert.equal(sent.at(-2)?.code, evdev);
      assert.equal(sent.at(-2)?.down, true);
      assert.equal(sent.at(-1)?.code, evdev);
      assert.equal(sent.at(-1)?.down, false);
    }
    // Alt+[ / Alt+] Niri navigation still works while #i is focused
    assert.equal(fireKey('keydown', { code: 'BracketLeft', key: '[', keyCode: 219, altKey: true }), true);
    assert.equal(fireKey('keyup', { code: 'BracketLeft', key: '[', keyCode: 219, altKey: true }), true);
    assert.deepEqual(navDeltas, [-1]);

    // -----------------------------------------------------------------------
    // 9. Clipboard safety: paste on #i, copy/cut on #i, and fallbackCopy (fbCopy)
    // -----------------------------------------------------------------------
    sent.length = 0;
    let pastePrevented = false;
    h.fakeWin.dispatchEvent({
      type: 'paste',
      target: imeEl,
      clipboardData: { getData: () => 'hello 中文' },
      preventDefault() { pastePrevented = true; },
    });
    assert.equal(pastePrevented, true, 'paste targeted at #i must preventDefault to avoid duplicate ime commit');
    assert.deepEqual(sent, [{ t: 'clipboard', text: 'hello 中文', seq: 1 }]);
    // Even if insertFromPaste input fires anyway, it must NOT emit ime commit
    imeEl.value = 'hello 中文';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertFromPaste', data: 'hello 中文', isComposing: false });
    assert.equal(imeEl.value, '');
    assert.equal(sent.length, 1);

    // Direct Ctrl+C/X copy/cut on empty #i is prevented so it never clobbers OS clipboard
    let copyPrevented = false;
    imeEl.dispatchEvent({ type: 'copy', target: imeEl, preventDefault() { copyPrevented = true; } });
    assert.equal(copyPrevented, true);

    // fallbackCopy copies lastClip without emitting spurious ime commit (even if input fires during copy)
    // and keeps #i focused on desktop, while restoring blur on touch devices
    sent.length = 0;
    const origExec = h.fakeDoc.execCommand;
    h.fakeDoc.execCommand = (cmd: string) => {
      const ok = origExec(cmd);
      imeEl.dispatchEvent({ type: 'input', inputType: 'insertText', data: imeEl.value, isComposing: false });
      return ok;
    };
    dom.onRemoteClipboard({ t: 'clipboard', text: 'remote-text-测试', seq: 2 });
    dom.copyClipboard();
    assert.equal(h.getExecCopyCalls(), 1);
    assert.equal(h.getLastCopiedText(), 'remote-text-测试');
    assert.equal(imeEl.value, '');
    assert.equal(sent.length, 0, 'fbCopy must never emit spurious ime commit');
    assert.equal(h.fakeDoc.activeElement, imeEl, 'desktop #i remains focused after fbCopy');

    // On touch device when #i was not focused, fbCopy must not leave #i focused (avoid soft keyboard pop)
    firePtr(cv1, 'pointerdown', { pointerType: 'touch', pointerId: 9, clientX: 100, clientY: 100 });
    assert.equal(h.fakeDoc.activeElement, null);
    sent.length = 0;
    dom.copyClipboard();
    assert.equal(sent.length, 0);
    assert.equal(h.fakeDoc.activeElement, null, 'touch #i must remain blurred after fbCopy');
    h.fakeDoc.execCommand = origExec;

    // Coarse-only touch device detection at initInput prevents auto-focus on window focus
    h.fakeWin.matchMedia = (q: string) => ({ matches: q.includes('coarse') });
    dom.initInput(
      (m) => sent.push(m), lay, (id) => { focusWindow(lay, id, vp); }, () => false,
      () => {}, () => {}, wsEl as any, imeEl, barEl, () => {},
    );
    assert.equal(dom.isTouchInput(), true);
    h.fakeWin.dispatchEvent({ type: 'focus' });
    assert.equal(h.fakeDoc.activeElement, null);
  } finally {
    Object.assign(g, orig);
  }
});

test('dom_input IME audit fixes: cross-window compWinId isolation, #m/#b mousedown, macOS non-ASCII/Dead, placeIme order & resize clamp, fbCopy pending-lock', async () => {
  const g = globalThis as any;
  const orig = { document: g.document, window: g.window };
  const h = makeHarness(false);

  try {
    // Use query suffix for a fresh ESM module instance bound to this test's fakeDoc/fakeWin
    const dom = await import('../platform/dom_input.ts?audit=1');
    const sent: any[] = [];
    const lay = createLayoutState();
    const vp = { w: 1280, h: 720 };
    applyLayout(lay, makeLayout(1, [makeTile(1, 1, true, false), makeTile(2, 1, false, false), makeTile(3, 1, false, true)]), vp);

    const wsEl = new h.FakeEl('div');
    const makeCol = (id: number) => {
      const col = new h.FakeEl('div') as any; col._id = id;
      const cv = new h.FakeEl('canvas') as any;
      col.append(cv); wsEl.append(col);
      return cv;
    };
    const cv1 = makeCol(1);
    const cv2 = makeCol(2);
    const cv3 = makeCol(3);
    let resolvePendingLock: (() => void) | null = null;
    cv3.requestPointerLock = () => new Promise<void>((res) => { resolvePendingLock = res; });

    const imeEl = new h.FakeEl('textarea') as any;
    const barEl = new h.FakeEl('div') as any;
    const blocked = false;

    // Mirror main.ts focWin & stepScroll focus-switch discipline
    const focWin = (winId: number) => {
      const prevFid = lay._focusedId;
      if (prevFid != null && prevFid !== winId) {
        dom.blurIme(prevFid);
        dom.releaseAllKeys(prevFid);
      }
      focusWindow(lay, winId, vp);
      dom.focusIme();
    };
    const stepScroll = (dir: number) => {
      const prevFid = lay._focusedId;
      const next = dir > 0 ? 2 : 1;
      if (prevFid != null && prevFid !== next) {
        dom.blurIme(prevFid);
        dom.releaseAllKeys(prevFid);
      }
      focusWindow(lay, next, vp);
      dom.focusIme();
    };

    dom.initInput(
      (m) => sent.push(m),
      lay,
      focWin,
      () => blocked,
      () => {},
      stepScroll,
      wsEl as any,
      imeEl,
      barEl,
      () => {},
    );

    const firePtr = (target: any, type: string, props: Record<string, any> = {}) => {
      const ev = {
        type, target, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1,
        clientX: 300, clientY: 200, movementX: 0, movementY: 0, timeStamp: 50,
        preventDefault() {},
        ...props,
      };
      if (type === 'pointerdown') h.fakeDoc.dispatchEvent(ev);
      wsEl.dispatchEvent(ev);
    };
    const fireKey = (type: 'keydown' | 'keyup', props: Record<string, any> = {}) => {
      let prevented = false;
      h.fakeWin.dispatchEvent({
        type, key: 'a', code: 'KeyA', keyCode: 65, isComposing: false,
        altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
        timeStamp: 100,
        preventDefault() { prevented = true; },
        getModifierState: () => false,
        ...props,
      });
      return prevented;
    };

    // -----------------------------------------------------------------------
    // 1. placeIme runs BEFORE foc(id)/focusIme on canvas pointerdown, and resize re-clamps
    // -----------------------------------------------------------------------
    firePtr(cv1, 'pointerdown', { clientX: 980, clientY: 610 });
    assert.equal(h.fakeDoc.activeElement, imeEl);
    // The VERY FIRST focus call triggered inside focWin(1) already saw the updated coordinates!
    assert.deepEqual(imeEl.focusPosSnapshots[0], { left: '980px', top: '610px' });

    // Viewport shrinks -> window resize re-clamps #i inside [0, innerWidth-1] x [0, innerHeight-1]
    h.fakeWin.innerWidth = 500;
    h.fakeWin.innerHeight = 400;
    h.fakeWin.dispatchEvent({ type: 'resize' });
    assert.equal(imeEl.style.left, '499px');
    assert.equal(imeEl.style.top, '399px');

    // Further shrink without resize event -> focusIme() re-clamps before calling focus()
    h.fakeWin.innerWidth = 320;
    h.fakeWin.innerHeight = 240;
    dom.focusIme();
    assert.equal(imeEl.style.left, '319px');
    assert.equal(imeEl.style.top, '239px');
    assert.deepEqual(imeEl.focusPosSnapshots.at(-1), { left: '319px', top: '239px' });
    h.fakeWin.innerWidth = 1280;
    h.fakeWin.innerHeight = 720;

    // -----------------------------------------------------------------------
    // 2. Cross-window IME isolation: focWin, stepScroll (Alt+Wheel), layout focus change,
    //    and async/sync compositionend after blurIme
    // -----------------------------------------------------------------------
    // 2a. focWin switch 1 -> 2 mid-composition + async delayed compositionend
    sent.length = 0;
    fireKey('keydown', { code: 'KeyA', key: 'a', keyCode: 65 });
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'nihao' });
    focWin(2);
    // Async compositionend arrives AFTER window 2 is already focused!
    imeEl.value = '你好';
    imeEl.dispatchEvent({ type: 'compositionend', data: '你好' });
    assert.equal(imeEl.value, '');
    // Preedit clear AND held key release MUST go to old winId=1; ZERO messages to winId=2!
    assert.deepEqual(sent.filter((m) => m.t === 'ime'), [
      { t: 'ime', winId: 1, commit: '', preedit: 'nihao', cursor: 5, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);
    assert.deepEqual(sent.filter((m) => m.t === 'key' && !m.down), [
      { t: 'key', winId: 1, code: 30, down: false, mods: 0, locked: -1, ts: 0 },
    ]);
    assert.equal(sent.some((m) => m.winId === 2), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // 2b. Alt+Wheel (stepScroll) mid-composition switches 2 -> 1 cleanly
    sent.length = 0;
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'ceshi' });
    wsEl.dispatchEvent({ type: 'wheel', target: cv2, altKey: true, deltaX: 0, deltaY: -120, deltaMode: 0, preventDefault() {} });
    // Delayed compositionend after scroll must be dropped
    imeEl.dispatchEvent({ type: 'compositionend', data: '测试' });
    assert.deepEqual(sent.filter((m) => m.t === 'ime'), [
      { t: 'ime', winId: 2, commit: '', preedit: 'ceshi', cursor: 5, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 2, commit: '', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);
    assert.equal(sent.some((m) => m.winId === 1), false);
    assert.equal(lay._focusedId, 1);

    // 2c. Server layout removes focused winId=1 and moves focus to winId=2 mid-composition
    //     (even when imeEl.blur() fires synchronous compositionend AFTER layout already changed fId() to 2!)
    sent.length = 0;
    fireKey('keydown', { code: 'KeyB', key: 'b', keyCode: 66 });
    imeEl.dispatchEvent({ type: 'compositionstart', data: '' });
    imeEl.dispatchEvent({ type: 'compositionupdate', data: 'zhong' });
    imeEl.onBlurHook = () => {
      imeEl.value = '中';
      imeEl.dispatchEvent({ type: 'compositionend', data: '中' });
    };
    const prevFid = lay._focusedId;
    applyLayout(lay, makeLayout(2, [makeTile(2, 1, true, false), makeTile(3, 1, false, true)]), vp);
    assert.equal(lay._focusedId, 2);
    dom.blurIme(prevFid);
    dom.releaseAllKeys(prevFid);
    dom.focusIme();
    imeEl.onBlurHook = null;
    // Both sync compositionend commit AND key release were routed to old winId=1, ZERO leak to winId=2!
    assert.deepEqual(sent.filter((m) => m.t === 'ime'), [
      { t: 'ime', winId: 1, commit: '', preedit: 'zhong', cursor: 5, delBefore: 0, delAfter: 0 },
      { t: 'ime', winId: 1, commit: '中', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 },
    ]);
    assert.deepEqual(sent.filter((m) => m.t === 'key' && !m.down), [
      { t: 'key', winId: 1, code: 48, down: false, mods: 0, locked: -1, ts: 0 },
    ]);
    assert.equal(sent.some((m) => m.winId === 2), false);
    assert.equal(h.fakeDoc.activeElement, imeEl);

    // -----------------------------------------------------------------------
    // 3. #m modifier bar mousedown prevents focus theft from #i (and verify main.ts #b wiring)
    // -----------------------------------------------------------------------
    let barMouseDownPrevented = false;
    barEl.dispatchEvent({ type: 'mousedown', target: barEl.children[0], preventDefault() { barMouseDownPrevented = true; } });
    assert.equal(barMouseDownPrevented, true, '#m mousedown must preventDefault so #i keeps focus');
    assert.equal(h.fakeDoc.activeElement, imeEl);

    const mainSrc = fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    assert.match(mainSrc, /on\(\$\('b'\),\s*'mousedown',\s*pd\)/, '#b mousedown must call pd to prevent focus theft');
    assert.match(mainSrc, /wc\(id,\s*'close'\),\s*focusIme\(\)/, 'tab close must preserve/restore #i focus');
    assert.match(mainSrc, /server_hello[\s\S]*if\s*\(lay\._wins\.size\)\s*focusIme\(\)/, 're-auth server_hello must restore #i focus');
    assert.match(mainSrc, /requestFullscreen\?\.\(\)/, 'bFull must guard missing requestFullscreen');

    // -----------------------------------------------------------------------
    // 4. macOS standalone Chinese punctuation (non-ASCII ev.key) & Dead keys
    //    pass through when #i is focused, but still emit evdev when #i is NOT focused
    // -----------------------------------------------------------------------
    sent.length = 0;
    assert.equal(h.fakeDoc.activeElement, imeEl);
    // macOS Chinese comma: isComposing=false, keyCode=188, key='，'
    assert.equal(fireKey('keydown', { key: '，', code: 'Comma', keyCode: 188, isComposing: false }), false);
    imeEl.value = '，';
    imeEl.dispatchEvent({ type: 'input', inputType: 'insertText', data: '，', isComposing: false });
    assert.equal(fireKey('keyup', { key: '，', code: 'Comma', keyCode: 188, isComposing: false }), false);
    // Dead key while #i is focused
    assert.equal(fireKey('keydown', { key: 'Dead', code: 'Quote', keyCode: 222, isComposing: false }), false);
    assert.equal(fireKey('keyup', { key: 'Dead', code: 'Quote', keyCode: 222, isComposing: false }), false);
    assert.equal(sent.filter((m) => m.t === 'key').length, 0);
    assert.deepEqual(sent, [{ t: 'ime', winId: 2, commit: '，', preedit: '', cursor: 0, delBefore: 0, delAfter: 0 }]);

    // Ctrl+non-ASCII still sends evdev shortcut (not hijacked by text passthrough)
    sent.length = 0;
    assert.equal(fireKey('keydown', { key: '，', code: 'Comma', keyCode: 188, ctrlKey: true }), true);
    assert.equal(fireKey('keyup', { key: '，', code: 'Comma', keyCode: 188, ctrlKey: true }), true);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].code, 51);

    // When #i is NOT focused (e.g., Pointer Lock game), non-ASCII & Dead keys MUST emit raw evdev!
    sent.length = 0;
    dom.blurIme();
    assert.equal(h.fakeDoc.activeElement, null);
    assert.equal(fireKey('keydown', { key: '，', code: 'Comma', keyCode: 188, isComposing: false }), true);
    assert.equal(fireKey('keyup', { key: '，', code: 'Comma', keyCode: 188, isComposing: false }), true);
    assert.equal(fireKey('keydown', { key: 'Dead', code: 'Quote', keyCode: 222, isComposing: false }), true);
    assert.equal(fireKey('keyup', { key: 'Dead', code: 'Quote', keyCode: 222, isComposing: false }), true);
    assert.deepEqual(sent.map((m) => [m.code, m.down]), [
      [51, true], [51, false],
      [40, true], [40, false],
    ]);

    // -----------------------------------------------------------------------
    // 5. fbCopy while Pointer Lock is pending (pendingLockWinId > 0) must not leave #i focused
    // -----------------------------------------------------------------------
    firePtr(cv3, 'pointerdown', { clientX: 200, clientY: 200 });
    assert.equal(h.fakeDoc.activeElement, null);
    dom.onRemoteClipboard({ t: 'clipboard', text: 'lock-pending-copy', seq: 9 });
    dom.copyClipboard();
    assert.equal(h.getLastCopiedText(), 'lock-pending-copy');
    assert.equal(h.fakeDoc.activeElement, null, '#i must remain blurred while pointer lock is pending');
    resolvePendingLock?.();
  } finally {
    Object.assign(g, orig);
  }
});
