/**
 * Helpers around Chrome/Edge extension commands. The actual key bindings are
 * owned by the browser (edge://extensions/shortcuts); this module only reads
 * them and opens that page.
 */
export const SHORTCUT_TOGGLE = "toggle-page-translation";
export const SHORTCUT_RESCAN = "rescan-page";

export function shortcutsSettingsUrl() {
  const edge = /\bEdg\//.test(navigator.userAgent || "");
  return edge ? "edge://extensions/shortcuts" : "chrome://extensions/shortcuts";
}

export async function readShortcutMap() {
  try {
    const commands = await chrome.commands.getAll();
    const map = {};
    for (const command of commands) map[command.name] = command.shortcut || "";
    return map;
  } catch {
    return {};
  }
}

/** Opens the browser's shortcut settings page. Returns false when blocked. */
export async function openShortcutsSettings() {
  const url = shortcutsSettingsUrl();
  try {
    await chrome.tabs.create({ url });
    return true;
  } catch {
    return false;
  }
}

export async function copyShortcutUrl() {
  try {
    await navigator.clipboard.writeText(shortcutsSettingsUrl());
    return true;
  } catch {
    return false;
  }
}
