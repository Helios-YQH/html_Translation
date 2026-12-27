import { DEFAULT_LANGUAGE } from "./languages.js";
import { normalizeShortcuts } from "./shortcuts.js";

export const SETTINGS_KEY = "settings";
export const CACHE_VERSION = "v1";
export const PROMPT_VERSION = "blt-v3-math-placeholder";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_MODEL = "deepseek-chat";
export const OPEN_OPTIONS_MESSAGE = "OPEN_OPTIONS";

export const DEFAULT_SETTINGS = Object.freeze({
  targetLang: DEFAULT_LANGUAGE,
  selectionEnabled: true,
  selectionTrigger: "icon", // "off" | "direct" | "icon" | "ctrl" | "alt" | "shift"
  hoverTranslate: "off", // "off" | "direct" | "ctrl" | "alt" | "shift"
  subtitleEnabled: true,
  displayMode: "bilingual", // "bilingual" | "only" | "smart"
  smartWordCount: 3, // smart mode: at most this many words...
  smartWordLength: 10, // ...and every word shorter than this is "short text"
  smartShortMode: "original", // smart mode short text: "original" | "translate"
  shortcuts: normalizeShortcuts(),
  autoTranslateSites: [], // hostnames where a page is translated automatically
  neverTranslateSites: [], // hostnames excluded from automatic translation
  autoTranslateLanguages: [], // source languages (e.g. "en") translated automatically
  providerMode: "direct", // "direct" = 浏览器直连 DeepSeek；"backend" = 自建代理
  apiKey: "",
  model: DEFAULT_MODEL,
  backendUrl: "http://127.0.0.1:8787",
  backendToken: ""
});

/** Merge stored settings with defaults. Never throws on missing storage. */
export async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const saved = stored[SETTINGS_KEY] || {};
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  merged.shortcuts = normalizeShortcuts(saved.shortcuts);
  // Migrate the old boolean "划词翻译" switch to trigger modes.
  if (saved.selectionTrigger === undefined && saved.selectionEnabled === false) {
    merged.selectionTrigger = "off";
  }
  return merged;
}

/** Save a partial settings update and return the complete resulting settings. */
export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export function isConfigured(settings) {
  if (!settings) return false;
  if (settings.providerMode === "backend") {
    try {
      const url = new URL(settings.backendUrl);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }
  return Boolean(String(settings.apiKey || "").trim());
}

export function settingsIssue(settings) {
  if (settings.providerMode === "backend") {
    try {
      const url = new URL(settings.backendUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return "后台地址必须使用 http:// 或 https://";
      }
      return "";
    } catch {
      return "请填写有效的后台地址，例如 http://127.0.0.1:8787";
    }
  }
  return String(settings.apiKey || "").trim() ? "" : "请先配置 DeepSeek API Key";
}
