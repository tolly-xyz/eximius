import { cdp } from "./debugger";
import { HttpError } from "./errors";

const MODIFIERS: Record<string, { bit: number; code: string; vk: number }> = {
  Alt: { bit: 1, code: "AltLeft", vk: 18 },
  Control: { bit: 2, code: "ControlLeft", vk: 17 },
  Meta: { bit: 4, code: "MetaLeft", vk: 91 },
  Shift: { bit: 8, code: "ShiftLeft", vk: 16 },
};

const NAMED: Record<string, { vk: number; text?: string }> = {
  Enter: { vk: 13, text: "\r" },
  Tab: { vk: 9 },
  Escape: { vk: 27 },
  Backspace: { vk: 8 },
  Delete: { vk: 46 },
  PageUp: { vk: 33 },
  PageDown: { vk: 34 },
  End: { vk: 35 },
  Home: { vk: 36 },
  ArrowLeft: { vk: 37 },
  ArrowUp: { vk: 38 },
  ArrowRight: { vk: 39 },
  ArrowDown: { vk: 40 },
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = { vk: 111 + i };

// US layout punctuation: unshifted character, shifted character, code, key code
const PUNCTUATION: [string, string, string, number][] = [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];

type Key = { key: string; code: string; vk: number; text?: string; shift?: boolean };

export function keyFor(name: string): Key | undefined {
  if (NAMED[name]) return { key: name, code: name, ...NAMED[name] };
  if (name === " " || name === "Space")
    return { key: " ", code: "Space", vk: 32, text: " " };
  if (/^[a-z]$/i.test(name)) {
    const upper = name.toUpperCase();
    return {
      key: name,
      code: `Key${upper}`,
      vk: upper.charCodeAt(0),
      text: name,
      shift: name === upper,
    };
  }
  const digit = /^[0-9]$/.test(name) ? Number(name) : ")!@#$%^&*(".indexOf(name);
  if (name.length === 1 && digit >= 0)
    return {
      key: name,
      code: `Digit${digit}`,
      vk: 48 + digit,
      text: name,
      shift: !/[0-9]/.test(name),
    };
  for (const [plain, shifted, code, vk] of PUNCTUATION)
    if (name === plain || name === shifted)
      return { key: name, code, vk, text: name, shift: name === shifted };
}

const keyEvent = (
  tabId: number,
  type: "keyDown" | "rawKeyDown" | "keyUp",
  key: Pick<Key, "key" | "code" | "vk" | "text">,
  modifiers: number,
) =>
  cdp(tabId, "Input.dispatchKeyEvent", {
    type,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.vk,
    text: type === "keyDown" ? key.text : undefined,
    modifiers,
  });

/** Presses a key or a combination such as "Control+Enter". */
export async function press(tabId: number, combo: string) {
  // the lookbehind keeps "Control++" meaning Control and "+"
  const names = combo.split(/(?<=.)\+(?=.)/);
  const key = keyFor(names.pop()!);
  if (!key || names.some((name) => !MODIFIERS[name]))
    throw new HttpError(400, `unknown key: ${combo}`);
  if (key.shift && !names.includes("Shift")) names.push("Shift");

  let modifiers = 0;
  for (const name of names) {
    modifiers |= MODIFIERS[name].bit;
    await keyEvent(tabId, "rawKeyDown", { key: name, ...MODIFIERS[name] }, modifiers);
  }
  // Control, Alt and Meta make it a shortcut, which types nothing.
  const types = key.text !== undefined && !(modifiers & 7);
  await keyEvent(tabId, types ? "keyDown" : "rawKeyDown", key, modifiers);
  await keyEvent(tabId, "keyUp", key, modifiers);
  for (const name of names.reverse()) {
    modifiers &= ~MODIFIERS[name].bit;
    await keyEvent(tabId, "keyUp", { key: name, ...MODIFIERS[name] }, modifiers);
  }
}

/** Types with real key events, except for characters no US keyboard has. */
export async function type(tabId: number, text: string) {
  const segments = new Intl.Segmenter().segment(text.replace(/\r\n?/g, "\n"));
  for (const { segment } of segments) {
    // Shift+Enter inserts a line break without submitting chat boxes; `submit` uses bare Enter.
    if (segment === "\n") await press(tabId, "Shift+Enter");
    else if (keyFor(segment)) await press(tabId, segment);
    else await cdp(tabId, "Input.insertText", { text: segment });
  }
}

export const move = (tabId: number, x: number, y: number) =>
  cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });

export async function click(
  tabId: number,
  x: number,
  y: number,
  button: "left" | "right" = "left",
  count = 1,
) {
  await move(tabId, x, y);
  const buttons = button === "left" ? 1 : 2;
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    const event = { x, y, button, clickCount };
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", buttons, ...event });
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...event });
  }
}

export const wheel = (tabId: number, x: number, y: number, deltaX: number, deltaY: number) =>
  cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
