/**
 * User-configurable keyboard shortcuts, owned by the extension itself.
 *
 * A shortcut is either:
 *   { type: "combo", code: "KeyK", ctrl, alt, shift, meta }   e.g. Ctrl+K
 *   { type: "tap", key: "Control" | "Alt" | "Shift" | "Meta", count: 2 | 3 }
 * or null when the user cleared it.
 *
 * Key bindings live in chrome.storage settings.shortcuts. The content script
 * has the same matching logic (it cannot import an ES module).
 */

export const SHORTCUT_ACTIONS = ["toggle", "rescan"];
export const MULTI_TAP_MODIFIERS = ["Control", "Alt", "Shift", "Meta"];

export const DEFAULT_SHORTCUTS = Object.freeze({
  toggle: Object.freeze({ type: "combo", code: "KeyT", ctrl: false, alt: true, shift: true, meta: false }),
  rescan: Object.freeze({ type: "combo", code: "KeyR", ctrl: false, alt: true, shift: true, meta: false })
});

function cloneShortcut(shortcut) {
  return shortcut ? { ...shortcut } : null;
}

function normalizeShortcut(value, fallback) {
  if (value === null) return null;
  if (!value || typeof value !== "object") return cloneShortcut(fallback);
  if (value.type === "tap") {
    if (
      typeof value.key === "string" &&
      value.key.length > 0 &&
      value.key.length < 40 &&
      (value.count === 2 || value.count === 3)
    ) {
      return { type: "tap", key: value.key, count: value.count };
    }
    return cloneShortcut(fallback);
  }
  if (value.type === "combo") {
    if (
      typeof value.code === "string" &&
      value.code.length > 0 &&
      value.code.length < 40 &&
      (value.ctrl || value.alt || value.meta)
    ) {
      return {
        type: "combo",
        code: value.code,
        ctrl: Boolean(value.ctrl),
        alt: Boolean(value.alt),
        shift: Boolean(value.shift),
        meta: Boolean(value.meta)
      };
    }
  }
  return cloneShortcut(fallback);
}

/** Fill missing/invalid entries from defaults, but keep explicit null (cleared). */
export function normalizeShortcuts(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    toggle: normalizeShortcut(source.toggle, DEFAULT_SHORTCUTS.toggle),
    rescan: normalizeShortcut(source.rescan, DEFAULT_SHORTCUTS.rescan)
  };
}

export function shortcutsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  if (a.type === "tap") return a.key === b.key && a.count === b.count;
  return (
    a.code === b.code &&
    Boolean(a.ctrl) === Boolean(b.ctrl) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift) &&
    Boolean(a.meta) === Boolean(b.meta)
  );
}

export function modifierLabel(key) {
  if (key === "Control") return "Ctrl";
  if (key === "Meta") return "Win";
  return key;
}

export function keyLabel(code) {
  if (typeof code !== "string") return "";
  if (code.startsWith("Key") && code.length === 4) return code.slice(3);
  if (code.startsWith("Digit") && code.length === 6) return code.slice(5);
  if (code.startsWith("Numpad") && code.length > 6) return `Num${code.slice(6)}`;
  const named = {
    Space: "Space",
    Enter: "Enter",
    Tab: "Tab",
    Escape: "Esc",
    Backspace: "Backspace",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Semicolon: ";",
    Quote: "'",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    Minus: "-",
    Equal: "=",
    Backquote: "`"
  };
  return named[code] || code;
}

export function formatShortcut(shortcut) {
  if (!shortcut) return "未设置";
  if (shortcut.type === "tap") {
    const label = MULTI_TAP_MODIFIERS.includes(shortcut.key)
      ? modifierLabel(shortcut.key)
      : keyLabel(shortcut.key);
    return `${shortcut.count === 3 ? "三击" : "双击"} ${label}`;
  }
  const parts = [];
  if (shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.alt) parts.push("Alt");
  if (shortcut.shift) parts.push("Shift");
  if (shortcut.meta) parts.push("Win");
  parts.push(keyLabel(shortcut.code));
  return parts.join("+");
}
