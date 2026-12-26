import { DEFAULT_LANGUAGE } from "./languages.js";

export const SETTINGS_KEY = "settings";
export const CACHE_VERSION = "v1";
export const PROMPT_VERSION = "blt-v2-math";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_MODEL = "deepseek-chat";
export const OPEN_OPTIONS_MESSAGE = "OPEN_OPTIONS";

export const DEFAULT_SETTINGS = Object.freeze({
  targetLang: DEFAULT_LANGUAGE,
  selectionEnabled: true,
  subtitleEnabled: true,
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
  return { ...DEFAULT_SETTINGS, ...saved };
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
