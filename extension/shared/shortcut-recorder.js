import { SHORTCUT_ACTIONS, formatShortcut, keyLabel, modifierLabel } from "./shortcuts.js";

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta"]);
const MULTI_TAP_GAP_MS = 500;

/**
 * Attach a tiny keyboard-shortcut recorder to one or two buttons.
 * Clicking a button starts capture; the next chord or double/triple modifier
 * tap is sent to onCommit(action, shortcut). Escape cancels, Backspace clears.
 */
export function createShortcutRecorder({ buttons, getShortcuts, onCommit }) {
  let recordingAction = null;
  let tapKey = null;
  let tapCount = 0;
  let tapTimer = 0;

  function setPreview(text) {
    const button = buttons[recordingAction];
    if (button) button.textContent = text;
  }

  function clearTap() {
    clearTimeout(tapTimer);
    tapTimer = 0;
    tapKey = null;
    tapCount = 0;
  }

  function refresh() {
    for (const action of SHORTCUT_ACTIONS) {
      const button = buttons[action];
      if (!button) continue;
      const active = recordingAction === action;
      button.classList.toggle("capturing", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
      if (!active) {
        button.textContent = formatShortcut(getShortcuts()?.[action] ?? null);
      } else if (!tapCount) {
        button.textContent = button.dataset.idleText || "请按快捷键…";
      }
    }
  }

  function stop(doRefresh = true) {
    if (!recordingAction) return;
    recordingAction = null;
    clearTap();
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", onWindowBlur);
    if (doRefresh) refresh();
  }

  function onWindowBlur() {
    stop();
  }

  function commit(shortcut) {
    const action = recordingAction;
    if (!action) return;
    stop(false);
    onCommit(action, shortcut);
    refresh();
  }

  function registerTap(keyId, label) {
    if (tapKey === keyId) tapCount += 1;
    else {
      tapKey = keyId;
      tapCount = 1;
    }
    clearTimeout(tapTimer);
    setPreview(
      tapCount === 1
        ? `再按一次 ${label}…`
        : tapCount === 2
          ? "再按一次为三击…"
          : "松开后生效…"
    );
    tapTimer = setTimeout(() => {
      const count = tapCount;
      if (count >= 2) {
        commit({ type: "tap", key: tapKey, count: count >= 3 ? 3 : 2 });
      } else {
        clearTap();
        refresh();
      }
    }, MULTI_TAP_GAP_MS);
  }

  function onKeyDown(event) {
    if (!recordingAction) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.isComposing || event.repeat) return;
    const key = event.key;

    if (key === "Escape") {
      stop();
      return;
    }
    if (key === "Backspace" || key === "Delete") {
      commit(null);
      return;
    }

    if (MODIFIER_KEYS.has(key)) {
      const otherHeld =
        (key !== "Control" && event.ctrlKey) ||
        (key !== "Alt" && event.altKey) ||
        (key !== "Shift" && event.shiftKey) ||
        (key !== "Meta" && event.metaKey);
      if (otherHeld) {
        clearTap();
        refresh();
        return;
      }
      registerTap(key, modifierLabel(key));
      return;
    }

    if (event.ctrlKey || event.altKey || event.metaKey) {
      commit({
        type: "combo",
        code: event.code || event.key,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
        meta: event.metaKey
      });
      return;
    }

    // Any other key can be used as a double/triple tap too (e.g. J, J).
    const tapId = event.code || event.key;
    registerTap(tapId, keyLabel(tapId));
  }

  function start(action) {
    if (recordingAction === action) {
      stop();
      return;
    }
    if (recordingAction) stop(false);
    clearTap();
    recordingAction = action;
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    refresh();
  }

  for (const action of SHORTCUT_ACTIONS) {
    const button = buttons[action];
    if (!button) continue;
    button.addEventListener("click", () => start(action));
  }
  refresh();

  return { start, stop, refresh, isRecording: () => Boolean(recordingAction) };
}
