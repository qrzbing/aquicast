// KeyboardEvent.code -> Linux evdev keycodes, XKB modifier masks, pointer buttons, wheel normalization.
// Pure logic: zero DOM or browser APIs.

export const MOD_SHIFT = 1, MOD_CTRL = 4, MOD_ALT = 8, MOD_SUPER = 64, LOCK_CAPS = 2, LOCK_NUM = 16;
export const BTN_LEFT = 272, BTN_RIGHT = 273, BTN_MIDDLE = 274, BTN_SIDE = 275, BTN_EXTRA = 276;

const KEY_MAP: Record<string, number> = {};
let _k = 0;
// Sequential evdev table: numeric token sets current code; shorthand: <=Left >=Right ^=Arrow #=Numpad
'1 Escape 12 Minus Equal Backspace Tab 26 Bracket< Bracket> Enter Control< 39 Semicolon Quote Backquote Shift< Backslash 51 Comma Period Slash Shift> #Multiply Alt< Space CapsLock 69 NumLock ScrollLock #7 #8 #9 #Subtract #4 #5 #6 #Add #1 #2 #3 #0 #Decimal 86 IntlBackslash F11 F12 96 #Enter Control> #Divide PrintScreen Alt> 102 Home ^Up PageUp ^Left ^Right End ^Down PageDown Insert Delete 117 #Equal 119 Pause 121 #Comma 125 Meta< Meta> ContextMenu 125 OS< OS>'
  .split(' ')
  .forEach((t) => (+t ? (_k = +t) : (KEY_MAP[t.replace('<', 'Left').replace('>', 'Right').replace('^', 'Arrow').replace('#', 'Numpad')] = _k++)));

['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'].forEach((r, j) => [...r].forEach((c, i) => (KEY_MAP['Key' + c] = 16 + j * 14 + i)));
for (let i = 1; i < 25; i++) i < 11 ? (KEY_MAP['Digit' + (i % 10)] = i + 1, KEY_MAP['F' + i] = 58 + i) : i > 12 && (KEY_MAP['F' + i] = 170 + i);

export const codeToEvdev = (code: string): number => KEY_MAP[code] ?? 0;

export interface ModInput {
  shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean;
  capsLock?: boolean; numLock?: boolean;
}

export const buildModMasks = (s: ModInput, caps = s.capsLock, num = s.numLock): { mods: number; locked: number } => ({
  mods: ((s.shiftKey as any) & 1) | ((s.ctrlKey as any) << 2) | ((s.altKey as any) << 3) | ((s.metaKey as any) << 6),
  locked: ((caps as any) << 1) | ((num as any) << 4),
});

const BTNS = [272, 274, 273, 275, 276];
export const mapPointerButton = (button: number): number => BTNS[button] ?? 0;

export function normalizeWheel(dx: number, dy: number, mode: number): { dx: number; dy: number; discrete: boolean } {
  const a = Math.abs(dy), discrete = !!mode || (!dx && (a === 100 || a === 120));
  const k = mode === 1 ? 15 : mode ? 120 : discrete ? 15 / a : 1;
  return { dx: dx * k || 0, dy: dy * k || 0, discrete };
}

export interface ContainRect { x: number; y: number; w: number; h: number; }

// Compute the letterboxed `object-fit: contain` sub-rect of (srcW x srcH) inside (boxW x boxH).
export function computeContainRect(boxW: number, boxH: number, srcW: number, srcH: number): ContainRect {
  if (boxW <= 0 || boxH <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  if (srcW <= 0 || srcH <= 0) return { x: 0, y: 0, w: boxW, h: boxH };
  const s = Math.min(boxW / srcW, boxH / srcH);
  const w = srcW * s, h = srcH * s;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}
