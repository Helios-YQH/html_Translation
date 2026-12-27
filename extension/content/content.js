/*
 * 双语镜 content script
 * ---------------------
 * Runs in the extension's isolated world on every http(s) page. It owns:
 *   1. Bilingual page translation (collect blocks -> background -> insert)
 *   2. Selection translation (Shadow DOM trigger + result card)
 *   3. Existing-caption video subtitles (HTML5 textTracks; no ASR)
 *
 * This file is intentionally self-contained (not an ES module) so that it can
 * be injected either by manifest content_scripts or chrome.scripting.
 */
(() => {
  "use strict";

  if (globalThis.__bilingualLensLoaded) return;
  globalThis.__bilingualLensLoaded = true;
  const IS_TOP_FRAME = window.top === window;

  /* ------------------------------------------------------------------ */
  /* Configuration and tiny helpers                                      */
  /* ------------------------------------------------------------------ */

  const MAX_SELECTION_CHARS = 3000;
  const MAX_BLOCK_CHARS = 3000;
  const MAX_BLOCKS_PER_PAGE = 800;
  const PAGE_BATCH_MAX_ITEMS = 12;
  const PAGE_BATCH_MAX_CHARS = 3000;
  const PAGE_SCAN_DEBOUNCE_MS = 650;
  const SELECTION_LIMIT_MESSAGE = `选中文本太长，最多支持 ${MAX_SELECTION_CHARS} 个字符，请缩短后再试。`;

  const DEFAULT_SETTINGS = Object.freeze({
    targetLang: "zh-CN",
    selectionEnabled: true,
    selectionTrigger: "icon", // "off" | "direct" | "icon" | "ctrl" | "alt" | "shift"
    hoverTranslate: "off", // "off" | "direct" | "ctrl" | "alt" | "shift"
    subtitleEnabled: true,
    displayMode: "bilingual",
    smartWordCount: 3,
    smartWordLength: 10,
    smartShortMode: "original",
    shortcuts: {
      toggle: { type: "combo", code: "KeyT", ctrl: false, alt: true, shift: true, meta: false },
      rescan: { type: "combo", code: "KeyR", ctrl: false, alt: true, shift: true, meta: false }
    },
    autoTranslateSites: [],
    neverTranslateSites: [],
    autoTranslateLanguages: [],
    providerMode: "direct",
    apiKey: "",
    model: "deepseek-chat",
    backendUrl: "http://127.0.0.1:8787",
    backendToken: ""
  });

  const LANGUAGE_NAMES = Object.freeze({
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文",
    en: "English",
    ja: "日本語",
    ko: "한국어",
    fr: "Français",
    de: "Deutsch",
    es: "Español",
    ru: "Русский",
    pt: "Português"
  });

  let settings = { ...DEFAULT_SETTINGS };

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function normalizeOneShortcut(value, fallback) {
    if (value === null) return null;
    if (!value || typeof value !== "object") return fallback ? { ...fallback } : null;
    if (
      value.type === "tap" &&
      typeof value.key === "string" &&
      value.key.length > 0 &&
      value.key.length < 40 &&
      (value.count === 2 || value.count === 3)
    ) {
      return { type: "tap", key: value.key, count: value.count };
    }
    if (
      value.type === "combo" &&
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
    return fallback ? { ...fallback } : null;
  }

  function normalizeShortcutSettings(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    return {
      toggle: normalizeOneShortcut(source.toggle, DEFAULT_SETTINGS.shortcuts.toggle),
      rescan: normalizeOneShortcut(source.rescan, DEFAULT_SETTINGS.shortcuts.rescan)
    };
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get("settings");
      const saved = stored.settings || {};
      settings = { ...DEFAULT_SETTINGS, ...saved };
      settings.shortcuts = normalizeShortcutSettings(saved.shortcuts);
      // Migrate the old boolean "划词翻译" switch to trigger modes.
      if (saved.selectionTrigger === undefined && saved.selectionEnabled === false) {
        settings.selectionTrigger = "off";
      }
    } catch {
      settings = { ...DEFAULT_SETTINGS };
      settings.shortcuts = normalizeShortcutSettings();
    }
    return settings;
  }

  function isConfigured(candidate = settings) {
    if (candidate.providerMode === "backend") {
      try {
        const url = new URL(candidate.backendUrl);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }
    return Boolean(String(candidate.apiKey || "").trim());
  }

  function settingsIssue(candidate = settings) {
    if (candidate.providerMode === "backend") {
      try {
        const url = new URL(candidate.backendUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          return "后台地址必须使用 http:// 或 https://";
        }
        return "";
      } catch {
        return "请填写有效的后台地址，例如 http://127.0.0.1:8787";
      }
    }
    return String(candidate.apiKey || "").trim() ? "" : "尚未配置 DeepSeek API Key";
  }

  function targetLanguageName(code = settings.targetLang) {
    return LANGUAGE_NAMES[code] || code || "目标语言";
  }

  function friendlyError(error) {
    const message = String(error?.message || error || "").trim();
    if (error?.code === "MISSING_API_KEY") {
      return "尚未配置 DeepSeek API Key，请打开设置填写后再试。";
    }
    if (error?.code === "MISSING_BACKEND_URL" || error?.code === "BACKEND_UNAUTHORIZED") {
      return message || "自己的后台尚未配置好，请到设置里检查。";
    }
    if (/Extension context invalidated/i.test(message)) {
      return "扩展已更新，请刷新当前页面后再试。";
    }
    if (/Receiving end does not exist|Could not establish connection|message port closed/i.test(message)) {
      return "暂时连不上翻译后台，请在扩展管理页重新加载扩展后刷新页面。";
    }
    return message || "翻译没有成功，请稍后重试。";
  }

  function isSettingsRelatedCode(code) {
    return [
      "MISSING_API_KEY",
      "MISSING_BACKEND_URL",
      "BACKEND_UNAUTHORIZED",
      "AUTH_ERROR",
      "INSUFFICIENT_BALANCE"
    ].includes(code);
  }

  async function openOptionsPage() {
    try {
      await chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" });
    } catch {
      // The options page can also be opened from the extension icon.
    }
  }

  /**
   * Send a TRANSLATE request to the service worker and normalize errors.
   * Returns the full response ({translations, meta}).
   */
  async function translateViaBackground(texts, targetLang, trigger) {
    let response;
    try {
      response = await chrome.runtime.sendMessage({
        type: "TRANSLATE",
        texts,
        targetLang,
        trigger
      });
    } catch (error) {
      throw new Error(friendlyError(error));
    }
    if (!response || typeof response !== "object") {
      throw new Error("翻译服务没有响应，请稍后重试。");
    }
    if (!response.ok) {
      const error = new Error(response.error?.message || "翻译失败，请稍后重试。");
      error.code = response.error?.code;
      throw error;
    }
    if (!Array.isArray(response.translations) || response.translations.length !== texts.length) {
      throw new Error("翻译服务返回了异常结果，请重试。");
    }
    return response;
  }

  /* ------------------------------------------------------------------ */
  /* Shadow DOM UI: selection trigger/card + toast                        */
  /* ------------------------------------------------------------------ */

  const SHADOW_CSS = `
    :host { all: initial !important; }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .blt-ui-font {
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
    }
    #blt-sel-trigger {
      position: fixed;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 34px;
      padding: 0 12px 0 10px;
      border: 0;
      border-radius: 999px;
      background: linear-gradient(135deg, #2563eb 0%, #0d9488 100%);
      color: #ffffff;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28), inset 0 0 0 1px rgba(255,255,255,0.18);
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      font-size: 13px;
      font-weight: 600;
      line-height: 1;
      letter-spacing: 0.02em;
      white-space: nowrap;
      cursor: pointer;
      pointer-events: auto;
      user-select: none;
      -webkit-user-select: none;
      animation: blt-pop 0.14s ease-out;
      transform-origin: center bottom;
    }
    #blt-sel-trigger[data-placement="above"] { transform: translate(-50%, -100%); }
    #blt-sel-trigger[data-placement="below"] { transform: translate(-50%, 0); }
    #blt-sel-trigger:hover { filter: brightness(1.08); }
    #blt-sel-trigger:active { transform: translate(-50%, -100%) scale(0.97); }
    #blt-sel-trigger[data-placement="below"]:active { transform: translate(-50%, 0) scale(0.97); }
    .blt-sparkle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: rgba(255,255,255,0.18);
      font-size: 11px;
      line-height: 1;
    }
    #blt-sel-card {
      position: fixed;
      z-index: 2147483646;
      width: 372px;
      max-width: calc(100vw - 24px);
      padding: 14px 16px 12px;
      border: 1px solid rgba(15, 23, 42, 0.08);
      border-radius: 16px;
      background: #ffffff;
      color: #0f172a;
      box-shadow: 0 20px 60px rgba(15, 23, 42, 0.22), 0 2px 8px rgba(15, 23, 42, 0.06);
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      font-size: 14px;
      line-height: 1.5;
      text-align: left;
      pointer-events: auto;
      animation: blt-card-in 0.16s ease-out;
      overflow: hidden;
    }
    #blt-sel-card::before {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 3px;
      background: linear-gradient(90deg, #2563eb, #14b8a6 60%, #fbbf24);
    }
    .blt-card-head {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 2px;
    }
    .blt-brand {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      display: none;
    }
    .blt-brand-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 7px;
      background: linear-gradient(135deg, #2563eb, #0d9488);
      color: #ffffff;
      font-size: 12px;
      font-weight: 700;
      line-height: 1;
    }
    .blt-brand-name {
      color: #0f172a;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    .blt-lang-pill {
      display: inline-flex;
      align-items: center;
      height: 22px;
      max-width: 145px;
      padding: 0 8px;
      border-radius: 999px;
      background: #ecfdf5;
      color: #0f766e;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .blt-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      margin-left: auto;
      padding: 0;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: #64748b;
      font-family: inherit;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
    }
    .blt-icon-btn:hover { background: #f1f5f9; color: #0f172a; }
    .blt-source {
      margin: 10px 0 0;
      color: #64748b;
      font-size: 12.5px;
      line-height: 1.55;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 4.8em;
    }
    .blt-divider {
      height: 1px;
      margin: 10px 0;
      background: linear-gradient(90deg, #dbeafe, #ccfbf1 55%, rgba(251, 191, 36, 0.35));
    }
    .blt-result-wrap { min-height: 26px; }
    .blt-loading {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 26px;
      color: #64748b;
      font-size: 13px;
      line-height: 1.5;
    }
    .blt-spinner {
      width: 14px;
      height: 14px;
      flex: 0 0 auto;
      border: 2px solid #dbeafe;
      border-top-color: #2563eb;
      border-radius: 50%;
      animation: blt-spin 0.75s linear infinite;
    }
    .blt-translation {
      margin: 0;
      color: #0f172a;
      font-size: 16px;
      font-weight: 500;
      line-height: 1.68;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .blt-error {
      margin: 0;
      padding: 8px 10px;
      border: 1px solid #fecaca;
      border-radius: 9px;
      background: #fef2f2;
      color: #b91c1c;
      font-size: 12.5px;
      line-height: 1.6;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .blt-card-foot {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 7px;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid #f1f5f9;
    }
    .blt-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 28px;
      padding: 0 10px;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      background: #f8fafc;
      color: #334155;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      line-height: 1;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .blt-btn:hover { background: #eef2f7; border-color: #cbd5e1; }
    .blt-btn:active { transform: translateY(0.5px); }
    .blt-btn-ghost { border-color: transparent; background: transparent; color: #2563eb; }
    .blt-btn-ghost:hover { background: #eff6ff; border-color: transparent; }
    .blt-provider {
      margin-left: auto;
      display: none;
      color: #94a3b8;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      user-select: none;
    }
    #blt-toast {
      position: fixed;
      left: 50%;
      bottom: 28px;
      z-index: 2147483647;
      display: flex;
      align-items: center;
      gap: 12px;
      max-width: min(90vw, 560px);
      padding: 10px 14px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 11px;
      background: #0f172a;
      color: #f8fafc;
      box-shadow: 0 14px 44px rgba(15, 23, 42, 0.34);
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      font-size: 13px;
      line-height: 1.55;
      pointer-events: auto;
      transform: translateX(-50%);
      animation: blt-toast-in 0.18s ease-out;
    }
    #blt-toast[data-type="error"] { background: #7f1d1d; border-color: rgba(254, 202, 202, 0.22); }
    #blt-toast-text { white-space: pre-wrap; overflow-wrap: anywhere; }
    #blt-toast-action {
      flex: 0 0 auto;
      padding: 3px 8px;
      border: 1px solid rgba(147, 197, 253, 0.55);
      border-radius: 6px;
      background: transparent;
      color: #bfdbfe;
      font-family: inherit;
      font-size: 12px;
      cursor: pointer;
    }
    #blt-toast-action:hover { background: rgba(147, 197, 253, 0.14); }
    @keyframes blt-spin { to { transform: rotate(360deg); } }
    @keyframes blt-pop {
      from { opacity: 0; transform: translate(-50%, -90%) scale(0.9); }
      to { opacity: 1; }
    }
    @keyframes blt-card-in {
      from { opacity: 0; transform: translateY(5px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes blt-toast-in {
      from { opacity: 0; transform: translate(-50%, 8px); }
      to { opacity: 1; transform: translate(-50%, 0); }
    }
    #blt-fab {
      position: fixed;
      right: 16px;
      top: 46vh;
      z-index: 2147483644;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.62);
      border-radius: 50%;
      background: linear-gradient(140deg, #2563eb 0%, #0d9488 100%);
      color: #ffffff;
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.24);
      font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
      font-size: 16px;
      font-weight: 700;
      line-height: 1;
      opacity: 0.9;
      cursor: pointer;
      pointer-events: auto;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      transform: translateY(-50%);
      transition: transform 0.15s ease, opacity 0.15s ease;
    }
    #blt-fab:hover { opacity: 1; transform: translateY(-50%) scale(1.06); }
    #blt-fab:active { transform: translateY(-50%) scale(0.97); }
    #blt-fab::after {
      content: "";
      position: absolute;
      top: 1px;
      right: 1px;
      width: 8px;
      height: 8px;
      border: 1.5px solid rgba(255, 255, 255, 0.86);
      border-radius: 50%;
      background: #cbd5e1;
      opacity: 0;
      transition: opacity 0.15s ease;
      pointer-events: none;
    }
    #blt-fab[data-status="translating"]::after {
      opacity: 1;
      background: #fde68a;
      animation: blt-fab-pulse 1s ease-in-out infinite;
    }
    #blt-fab[data-status="done"]::after { opacity: 1; background: #86efac; }
    #blt-fab[data-status="error"]::after { opacity: 1; background: #fca5a5; }
    .blt-fab-glyph { pointer-events: none; }
    @keyframes blt-fab-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }
    @media print {
      #blt-fab { display: none !important; }
    }
  `;

  const SHADOW_MARKUP = `
    <button id="blt-fab" type="button" title="翻译当前页面" aria-label="翻译当前页面" data-status="idle">
      <span class="blt-fab-glyph" aria-hidden="true">译</span>
    </button>
    <button id="blt-sel-trigger" type="button" hidden aria-label="翻译选中文本">
      <span class="blt-sparkle" aria-hidden="true">✦</span><span>翻译</span>
    </button>
    <section id="blt-sel-card" role="dialog" aria-label="划词翻译" hidden>
      <header class="blt-card-head">
        <div class="blt-brand">
          <span class="blt-brand-mark" aria-hidden="true">译</span>
          <span class="blt-brand-name">双语镜</span>
        </div>
        <span id="blt-sel-lang" class="blt-lang-pill"></span>
        <button id="blt-sel-close" class="blt-icon-btn" type="button" aria-label="关闭翻译卡片">✕</button>
      </header>
      <p id="blt-sel-source" class="blt-source"></p>
      <div class="blt-divider" aria-hidden="true"></div>
      <div class="blt-result-wrap">
        <div id="blt-sel-loading" class="blt-loading"><span class="blt-spinner" aria-hidden="true"></span><span>正在翻译…</span></div>
        <p id="blt-sel-translation" class="blt-translation" hidden></p>
        <p id="blt-sel-error" class="blt-error" role="alert" hidden></p>
      </div>
      <footer class="blt-card-foot">
        <button id="blt-sel-copy" class="blt-btn" type="button" hidden>复制译文</button>
        <button id="blt-sel-retry" class="blt-btn" type="button" hidden>重试</button>
        <button id="blt-sel-settings" class="blt-btn blt-btn-ghost" type="button" hidden>打开设置</button>
        <span class="blt-provider">DeepSeek</span>
      </footer>
    </section>
    <div id="blt-toast" role="status" aria-live="polite" hidden>
      <span id="blt-toast-text"></span>
      <button id="blt-toast-action" type="button" hidden></button>
    </div>
  `;

  let uiHost = null;
  let uiShadow = null;
  let toastTimer = 0;
  let toastAction = null;
  let copyResetTimer = 0;
  let fabTopRatio = 0.46;
  let suppressFabClick = false;

  function ensureUi() {
    if (uiHost && uiHost.isConnected) return uiShadow;
    const host = document.createElement("bilingual-lens-ui");
    host.setAttribute("data-blt-ui", "1");
    host.style.setProperty("all", "initial", "important");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("top", "0", "important");
    host.style.setProperty("left", "0", "important");
    host.style.setProperty("width", "0", "important");
    host.style.setProperty("height", "0", "important");
    host.style.setProperty("margin", "0", "important");
    host.style.setProperty("padding", "0", "important");
    host.style.setProperty("border", "0", "important");
    host.style.setProperty("overflow", "visible", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    host.style.setProperty("pointer-events", "none", "important");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${SHADOW_CSS}</style>${SHADOW_MARKUP}`;
    uiHost = host;
    uiShadow = shadow;

    shadow.getElementById("blt-sel-close").addEventListener("click", () => hideSelectionCard());
    shadow.getElementById("blt-sel-copy").addEventListener("click", () => onCopyTranslation());
    shadow.getElementById("blt-sel-retry").addEventListener("click", () => retrySelectionTranslation());
    shadow.getElementById("blt-sel-settings").addEventListener("click", () => void openOptionsPage());
    shadow.getElementById("blt-sel-trigger").addEventListener("pointerdown", (event) => {
      // Keep the page text selection intact until the click handler fires.
      event.preventDefault();
      event.stopPropagation();
    });
    shadow.getElementById("blt-sel-trigger").addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (selectionTriggerInfo) openSelectionCard(selectionTriggerInfo);
    });
    shadow.getElementById("blt-toast-action").addEventListener("click", () => {
      const action = toastAction;
      hideToast();
      if (action) action();
    });
    const fab = shadow.getElementById("blt-fab");
    // Inside an iframe only translate the content; the floating ball belongs
    // to the top-level page so it is not drawn several times.
    if (!IS_TOP_FRAME) fab.hidden = true;
    let fabDrag = null;
    fab.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = fab.getBoundingClientRect();
      fabDrag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        centerY: rect.top + rect.height / 2,
        moved: false
      };
      try {
        fab.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is an enhancement; drag still works while over the ball.
      }
    });
    fab.addEventListener("pointermove", (event) => {
      if (!fabDrag || event.pointerId !== fabDrag.pointerId) return;
      const delta = event.clientY - fabDrag.startY;
      if (!fabDrag.moved && Math.abs(delta) < 4) return;
      fabDrag.moved = true;
      event.preventDefault();
      const center = clamp(fabDrag.centerY + delta, 52, Math.max(52, window.innerHeight - 52));
      fab.style.top = `${Math.round(center)}px`;
      fabTopRatio = center / window.innerHeight;
    });
    const finishFabDrag = (event) => {
      if (!fabDrag || event.pointerId !== fabDrag.pointerId) return;
      const moved = fabDrag.moved;
      fabDrag = null;
      try {
        fab.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release errors.
      }
      if (moved) {
        suppressFabClick = true;
        window.setTimeout(() => {
          suppressFabClick = false;
        }, 80);
        try {
          void chrome.storage.local
            .set({ fabTopRatio: Math.round(clamp(fabTopRatio, 0.08, 0.92) * 1000) / 1000 })
            .catch(() => {});
        } catch {
          // Saving the floating-ball position is best-effort.
        }
      }
    };
    fab.addEventListener("pointerup", finishFabDrag);
    fab.addEventListener("pointercancel", finishFabDrag);
    fab.addEventListener("click", (event) => {
      if (suppressFabClick) {
        suppressFabClick = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void handleFabClick();
    });
    document.documentElement.appendChild(host);
    applyFabPosition();
    updateFabState();
    return shadow;
  }

  function applyFabPosition() {
    if (!uiShadow) return;
    const fab = uiShadow.getElementById("blt-fab");
    if (!fab) return;
    const center = clamp(fabTopRatio * window.innerHeight, 52, Math.max(52, window.innerHeight - 52));
    fab.style.top = `${Math.round(center)}px`;
  }

  async function loadFabTopRatio() {
    try {
      const stored = await chrome.storage.local.get("fabTopRatio");
      const ratio = Number(stored.fabTopRatio);
      if (Number.isFinite(ratio)) fabTopRatio = clamp(ratio, 0.08, 0.92);
    } catch {
      // Use the default position.
    }
  }

  function updateFabState() {
    if (!uiShadow) return;
    const fab = uiShadow.getElementById("blt-fab");
    if (!fab) return;
    let status = "idle";
    let title = "翻译当前页面";
    if (page.active) {
      if (page.status === "translating") {
        status = "translating";
        title = "正在翻译… 点击可停止并恢复原文";
      } else if (page.status === "error") {
        status = "error";
        title = "翻译遇到问题，点击重试";
      } else {
        status = "done";
        title = "恢复原文";
      }
    }
    if (fab.dataset.status !== status) fab.dataset.status = status;
    if (fab.title !== title) fab.title = title;
    fab.setAttribute("aria-label", title);
  }

  async function handleFabClick() {
    closeSelectionUi();
    hideToast();
    if (!isConfigured(settings)) {
      await openOptionsPage();
      return;
    }
    // Ask the service worker to broadcast the toggle to every frame so an
    // e-mail body (or other embedded document) is translated together with
    // the top-level page.
    try {
      const response = await chrome.runtime.sendMessage({ type: "TOGGLE_ACTIVE_TAB" });
      if (!response?.ok) await togglePageTranslation();
    } catch {
      await togglePageTranslation();
    }
  }

  async function togglePageTranslation() {
    if (page.active) {
      if (page.status === "error") {
        return restartPageTranslation();
      }
      stopPageTranslation();
      return { ok: true, state: publicPageState() };
    }
    return startPageTranslation();
  }

  function uiElement(id) {
    return ensureUi().getElementById(id);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (uiShadow) {
      const toast = uiShadow.getElementById("blt-toast");
      if (toast) toast.hidden = true;
    }
    toastAction = null;
  }

  function showToast(message, options = {}) {
    const shadow = ensureUi();
    const toast = shadow.getElementById("blt-toast");
    const text = shadow.getElementById("blt-toast-text");
    const actionButton = shadow.getElementById("blt-toast-action");
    toast.dataset.type = options.type || "info";
    text.textContent = message;
    clearTimeout(toastTimer);
    if (options.actionLabel && typeof options.onAction === "function") {
      actionButton.textContent = options.actionLabel;
      actionButton.hidden = false;
      toastAction = options.onAction;
    } else {
      actionButton.hidden = true;
      actionButton.textContent = "";
      toastAction = null;
    }
    toast.hidden = false;
    toastTimer = window.setTimeout(() => hideToast(), options.duration ?? (options.type === "error" ? 6000 : 3200));
  }

  /* ------------------------------------------------------------------ */
  /* Selection translation                                               */
  /* ------------------------------------------------------------------ */

  let selectionTriggerInfo = null;
  let lastSelectionInfo = null;
  let selectionState = null; // { info, seq, translation, status }
  let selectionRequestSeq = 0;
  let selectionCheckTimer = 0;

  function eventInsideUi(event) {
    return Boolean(uiHost && typeof event.composedPath === "function" && event.composedPath().includes(uiHost));
  }

  function extractSelectedText(fragment) {
    if (fragment && typeof fragment.querySelectorAll === "function") {
      fragment
        .querySelectorAll("[data-blt-translation], bilingual-lens-ui, bilingual-lens-captions")
        .forEach((node) => node.remove());
    }
    return String(fragment?.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function getSelectionInfo() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    const anchorNode = selection.anchorNode;
    const anchorElement =
      anchorNode?.nodeType === Node.ELEMENT_NODE ? anchorNode : anchorNode?.parentElement;
    if (!anchorElement) return null;
    if (anchorElement.closest("bilingual-lens-ui, bilingual-lens-captions, [data-blt-ui], [data-blt-translation]")) {
      return null;
    }
    if (anchorElement.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")) {
      return null;
    }
    let text = "";
    try {
      text = extractSelectedText(range.cloneContents());
    } catch {
      text = selection.toString().replace(/\s+/g, " ").trim();
    }
    if (!text) return null;
    const rect = range.getBoundingClientRect();
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
    if (rect.width === 0 && rect.height === 0) return null;
    return {
      text,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      }
    };
  }

  function hideSelectionTrigger() {
    selectionTriggerInfo = null;
    if (uiShadow) {
      const trigger = uiShadow.getElementById("blt-sel-trigger");
      if (trigger) trigger.hidden = true;
    }
  }

  function showSelectionTrigger(info) {
    if (!isConfigured(settings)) {
      hideSelectionTrigger();
      return;
    }
    if (info.rect.bottom < 0 || info.rect.top > window.innerHeight) {
      hideSelectionTrigger();
      return;
    }
    const shadow = ensureUi();
    const trigger = shadow.getElementById("blt-sel-trigger");
    selectionTriggerInfo = info;
    const half = 44;
    const x = clamp(info.rect.left + info.rect.width / 2, half + 8, window.innerWidth - half - 8);
    let y;
    let placement;
    if (info.rect.top >= 46) {
      y = info.rect.top - 8;
      placement = "above";
    } else {
      y = clamp(info.rect.bottom + 10, 8, window.innerHeight - 42);
      placement = "below";
    }
    trigger.dataset.placement = placement;
    trigger.style.left = `${Math.round(x)}px`;
    trigger.style.top = `${Math.round(y)}px`;
    trigger.hidden = false;
  }

  function normalizeSelectionTrigger(value) {
    return ["off", "direct", "icon", "ctrl", "alt", "shift"].includes(value) ? value : "icon";
  }

  function selectionModifierSatisfied(event, mode) {
    if (mode === "ctrl") return Boolean(event?.ctrlKey);
    if (mode === "alt") return Boolean(event?.altKey);
    if (mode === "shift") return Boolean(event?.shiftKey);
    return true;
  }

  function scheduleSelectionUi(event) {
    clearTimeout(selectionCheckTimer);
    selectionCheckTimer = window.setTimeout(() => {
      const mode = normalizeSelectionTrigger(settings.selectionTrigger);
      if (mode === "off") {
        hideSelectionTrigger();
        return;
      }
      const info = getSelectionInfo();
      if (!info) {
        hideSelectionTrigger();
        return;
      }
      lastSelectionInfo = info;
      if (mode === "icon") {
        showSelectionTrigger(info);
      } else if (mode === "direct" || selectionModifierSatisfied(event, mode)) {
        // "直接翻译" or a held modifier triggers translation immediately
        // instead of showing the little button.
        hideSelectionTrigger();
        openSelectionCard(info);
      } else {
        hideSelectionTrigger();
      }
    }, 15);
  }

  function positionSelectionCard(rect) {
    if (!uiShadow || !selectionState) return;
    const card = uiShadow.getElementById("blt-sel-card");
    if (!card || card.hidden) return;
    const margin = 12;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    let left = rect.left + rect.width / 2 - width / 2;
    left = clamp(left, margin, Math.max(margin, window.innerWidth - width - margin));
    let top = rect.bottom + 10;
    if (top + height > window.innerHeight - margin) {
      top = rect.top - height - 10;
    }
    if (top < margin) {
      top = Math.max(margin, window.innerHeight - height - margin);
    }
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function resetSelectionResultUi() {
    if (!uiShadow) return;
    uiShadow.getElementById("blt-sel-loading").hidden = false;
    uiShadow.getElementById("blt-sel-translation").hidden = true;
    uiShadow.getElementById("blt-sel-translation").textContent = "";
    uiShadow.getElementById("blt-sel-error").hidden = true;
    uiShadow.getElementById("blt-sel-error").textContent = "";
    uiShadow.getElementById("blt-sel-copy").hidden = true;
    uiShadow.getElementById("blt-sel-copy").textContent = "复制译文";
    uiShadow.getElementById("blt-sel-retry").hidden = true;
    uiShadow.getElementById("blt-sel-settings").hidden = true;
    clearTimeout(copyResetTimer);
  }

  function showSelectionSuccess(translation) {
    const shadow = uiShadow;
    if (!shadow) return;
    shadow.getElementById("blt-sel-loading").hidden = true;
    shadow.getElementById("blt-sel-error").hidden = true;
    shadow.getElementById("blt-sel-translation").textContent = translation;
    shadow.getElementById("blt-sel-translation").hidden = false;
    shadow.getElementById("blt-sel-copy").hidden = false;
    shadow.getElementById("blt-sel-retry").hidden = true;
    shadow.getElementById("blt-sel-settings").hidden = true;
    if (selectionState) positionSelectionCard(selectionState.info.rect);
  }

  function showSelectionError(message, options = {}) {
    const shadow = uiShadow;
    if (!shadow) return;
    shadow.getElementById("blt-sel-loading").hidden = true;
    shadow.getElementById("blt-sel-translation").hidden = true;
    shadow.getElementById("blt-sel-copy").hidden = true;
    const error = shadow.getElementById("blt-sel-error");
    error.textContent = message;
    error.hidden = false;
    shadow.getElementById("blt-sel-retry").hidden = Boolean(options.noRetry);
    shadow.getElementById("blt-sel-settings").hidden = !options.showSettings;
    if (selectionState) positionSelectionCard(selectionState.info.rect);
  }

  async function runSelectionTranslation(seq, text) {
    const shadow = uiShadow;
    if (!shadow) return;
    try {
      const response = await translateViaBackground(
        [text],
        selectionState?.targetLang || settings.targetLang,
        selectionState?.origin === "hover" ? "hover" : "selection"
      );
      if (!selectionState || seq !== selectionRequestSeq || selectionState.seq !== seq) return;
      const translated = String(response.translations[0] || "").trim();
      if (!translated) throw new Error("模型没有返回译文，请重试。");
      selectionState.translation = translated;
      selectionState.status = "done";
      showSelectionSuccess(translated);
    } catch (error) {
      if (!selectionState || seq !== selectionRequestSeq || selectionState.seq !== seq) return;
      selectionState.status = "error";
      showSelectionError(friendlyError(error), {
        showSettings: isSettingsRelatedCode(error?.code)
      });
    }
  }

  function openSelectionCard(info, origin = "selection") {
    hideSelectionTrigger();
    lastSelectionInfo = info;
    const shadow = ensureUi();
    const card = shadow.getElementById("blt-sel-card");
    const seq = ++selectionRequestSeq;
    const targetLang = settings.targetLang;
    selectionState = {
      info,
      seq,
      targetLang,
      origin,
      translation: "",
      status: "loading"
    };
    shadow.getElementById("blt-sel-source").textContent = info.text;
    shadow.getElementById("blt-sel-lang").textContent = `→ ${targetLanguageName(targetLang)}`;
    shadow.getElementById("blt-sel-copy").textContent = "复制译文";
    resetSelectionResultUi();
    card.hidden = false;
    positionSelectionCard(info.rect);

    if (info.text.length > MAX_SELECTION_CHARS) {
      selectionState.status = "error";
      showSelectionError(SELECTION_LIMIT_MESSAGE, { noRetry: true });
      return;
    }
    const issue = settingsIssue(settings);
    if (issue) {
      selectionState.status = "error";
      showSelectionError(issue, { showSettings: true });
      return;
    }
    void runSelectionTranslation(seq, info.text);
  }

  function retrySelectionTranslation() {
    if (!selectionState) return;
    const { info } = selectionState;
    if (info.text.length > MAX_SELECTION_CHARS) return;
    const seq = ++selectionRequestSeq;
    selectionState.seq = seq;
    selectionState.status = "loading";
    selectionState.translation = "";
    resetSelectionResultUi();
    positionSelectionCard(info.rect);
    void runSelectionTranslation(seq, info.text);
  }

  function hideSelectionCard() {
    selectionRequestSeq += 1;
    selectionState = null;
    clearTimeout(copyResetTimer);
    if (uiShadow) {
      const card = uiShadow.getElementById("blt-sel-card");
      if (card) card.hidden = true;
    }
  }

  function closeSelectionUi() {
    hideSelectionTrigger();
    hideSelectionCard();
  }

  async function copyTextToClipboard(value) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // Fall through to execCommand below.
    }
    try {
      const textarea = document.createElement("textarea");
      textarea.value = value;
      textarea.setAttribute("readonly", "");
      textarea.style.cssText =
        "position:fixed !important;left:-9999px !important;top:0 !important;opacity:0 !important;pointer-events:none !important;";
      (document.body || document.documentElement).appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function onCopyTranslation() {
    if (!selectionState || selectionState.status !== "done") return;
    const ok = await copyTextToClipboard(selectionState.translation);
    if (!uiShadow) return;
    const button = uiShadow.getElementById("blt-sel-copy");
    button.textContent = ok ? "已复制 ✓" : "复制失败";
    clearTimeout(copyResetTimer);
    copyResetTimer = window.setTimeout(() => {
      if (uiShadow) {
        const current = uiShadow.getElementById("blt-sel-copy");
        if (current) current.textContent = "复制译文";
      }
    }, 1500);
  }

  function onDocumentMouseUp(event) {
    if (event.button !== 0) return;
    if (eventInsideUi(event)) return;
    scheduleSelectionUi(event);
  }

  function onDocumentKeyUp(event) {
    const key = String(event.key || "");
    const selectionKey =
      event.shiftKey ||
      key === "Shift" ||
      key.startsWith("Arrow") ||
      ["End", "Home", "PageUp", "PageDown"].includes(key) ||
      ((event.ctrlKey || event.metaKey) && key.toLowerCase() === "a");
    if (selectionKey) scheduleSelectionUi(event);
  }

  function onDocumentPointerDown(event) {
    if (event.button !== 0) return;
    if (eventInsideUi(event)) return;
    hideSelectionTrigger();
    hideSelectionCard();
  }

  function onDocumentKeyDown(event) {
    if (event.key === "Escape") {
      closeSelectionUi();
      hideToast();
    }
  }

  document.addEventListener("mouseup", onDocumentMouseUp, true);
  document.addEventListener("keyup", onDocumentKeyUp, true);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  window.addEventListener(
    "scroll",
    () => {
      if (selectionTriggerInfo) hideSelectionTrigger();
      if (selectionState?.origin === "hover" || hoverState.block) hideHoverCard();
    },
    true
  );
  window.addEventListener("resize", () => {
    hideSelectionTrigger();
    if (selectionState?.origin === "hover" || hoverState.block) hideHoverCard();
    if (selectionState) positionSelectionCard(selectionState.info.rect);
    applyFabPosition();
  });
  window.addEventListener("blur", () => {
    hideSelectionTrigger();
    hideHoverCard();
  });

  /* ------------------------------------------------------------------ */
  /* Hover translation                                                   */
  /* ------------------------------------------------------------------ */

  const HOVER_DELAY_MS = 450;
  const hoverState = { block: null, timer: 0, x: 0, y: 0 };

  function normalizeHoverTrigger(value) {
    return ["off", "direct", "ctrl", "alt", "shift"].includes(value) ? value : "off";
  }

  function hoverModifierSatisfied(event, mode) {
    if (mode === "ctrl") return Boolean(event?.ctrlKey);
    if (mode === "alt") return Boolean(event?.altKey);
    if (mode === "shift") return Boolean(event?.shiftKey);
    return true;
  }

  function clearHoverTimer() {
    if (hoverState.timer) clearTimeout(hoverState.timer);
    hoverState.timer = 0;
  }

  function hideHoverCard() {
    clearHoverTimer();
    hoverState.block = null;
    if (selectionState && selectionState.origin === "hover") hideSelectionCard();
  }

  function hoverBlockFromTarget(target) {
    let element = target && target.nodeType === Node.ELEMENT_NODE ? target : target?.parentElement;
    while (element && element !== document.body && element !== document.documentElement) {
      if (element.matches?.(PAGE_SKIP_SELECTOR)) return null;
      const display = getComputedStyle(element).display;
      if (isBlockLevelDisplay(display)) {
        if (display === "flex" || display === "inline-flex" || display === "grid" || display === "inline-grid") {
          return null;
        }
        if (element.matches(MATH_SELECTOR)) return null;
        if (hasBlockLevelChild(element, new WeakMap())) return null;
        return element;
      }
      element = element.parentElement;
    }
    return null;
  }

  function onHoverMove(event) {
    if (event.buttons) return;
    if (eventInsideUi(event)) return;
    const mode = normalizeHoverTrigger(settings.hoverTranslate);
    if (mode === "off" || !isConfigured(settings) || !hoverModifierSatisfied(event, mode)) {
      if (selectionState?.origin === "hover" || hoverState.block) hideHoverCard();
      return;
    }
    const block = hoverBlockFromTarget(event.target);
    if (!block) {
      if (selectionState?.origin === "hover" || hoverState.block) hideHoverCard();
      return;
    }
    if (hoverState.block === block) return;
    clearHoverTimer();
    if (selectionState?.origin === "hover") hideSelectionCard();
    hoverState.block = block;
    hoverState.x = event.clientX;
    hoverState.y = event.clientY;
    hoverState.timer = window.setTimeout(() => {
      hoverState.timer = 0;
      const activeBlock = hoverState.block;
      if (!activeBlock || !activeBlock.isConnected) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      const content = extractBlockContent(activeBlock);
      const text = content.text.replace(/\[\[MATH_\d+\]\]/g, "[公式]");
      if (text.length < 2 || text.length > MAX_SELECTION_CHARS || !/\p{L}/u.test(text)) return;
      const x = hoverState.x;
      const y = hoverState.y;
      openSelectionCard(
        {
          text,
          rect: { left: x, top: y, right: x + 2, bottom: y + 2, width: 2, height: 2 }
        },
        "hover"
      );
    }, HOVER_DELAY_MS);
  }

  document.addEventListener("mousemove", onHoverMove, { capture: true, passive: true });
  document.addEventListener(
    "keyup",
    (event) => {
      const mode = normalizeHoverTrigger(settings.hoverTranslate);
      if (mode === "ctrl" || mode === "alt" || mode === "shift") {
        if (!hoverModifierSatisfied(event, mode) && (selectionState?.origin === "hover" || hoverState.block)) {
          hideHoverCard();
        }
      }
    },
    true
  );
  document.addEventListener("mouseleave", () => hideHoverCard(), true);

  // Initialise listeners on the card buttons now only when the UI is created.
  // The handlers reference the functions above, which are hoisted.
  /* ------------------------------------------------------------------ */
  /* Bilingual page translation                                          */
  /* ------------------------------------------------------------------ */

  const PAGE_SKIP_SELECTOR = [
    "script",
    "style",
    "noscript",
    "template",
    "textarea",
    "input",
    "select",
    "option",
    "button",
    "code",
    "pre",
    "kbd",
    "samp",
    "svg",
    "canvas",
    "iframe",
    "object",
    "embed",
    "audio",
    "video",
    "form",
    "[contenteditable='true']",
    "[contenteditable='']",
    "[translate='no']",
    ".notranslate",
    "[aria-hidden='true']",
    "[role='textbox']",
    "[data-blt-translation]",
    "[data-blt-state]",
    "bilingual-lens-ui",
    "bilingual-lens-captions"
  ].join(",");

  const page = {
    active: false,
    status: "idle", // idle | translating | done | error
    targetLang: null,
    total: 0,
    done: 0,
    error: null,
    token: 0,
    running: null,
    rerun: false,
    autoPaused: false,
    observer: null,
    scanTimer: 0,
    limitToastShown: false
  };

  const BLOCK_LEVEL_DISPLAYS = new Set([
    "block",
    "flow-root",
    "list-item",
    "flex",
    "grid",
    "table",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
    "table-row",
    "table-cell",
    "table-caption"
  ]);

  function isBlockLevelDisplay(display) {
    // Use an allow-list instead of "not inline": MathML elements compute to
    // display:"math", which wrongly looked like a block and caused Wikipedia
    // paragraphs containing formulas to be skipped. Inline MathML flows
    // through its surrounding paragraph like ordinary inline text.
    return BLOCK_LEVEL_DISPLAYS.has(display);
  }

  const MATH_SELECTOR = [
    "math",
    "mjx-container",
    ".mwe-math-element",
    ".mwe-math-mathml-inline",
    ".mwe-math-mathml-display",
    ".katex",
    ".katex-display",
    ".MathJax",
    ".MathJax_Display"
  ].join(",");

  // Wikipedia's MathJax integration copies the original MathML into a
  // visually hidden accessibility wrapper and renders a separate visible
  // <mjx-container> next to it. The wrapper computes to display:block in
  // several skins (it is clipped to 1px instead), so it has to be ignored when
  // deciding whether a paragraph contains block-level children. The visible
  // <mjx-container> is the formula we keep.
  const MATH_SOURCE_SELECTOR = ".mwe-math-mathml-a11y";

  // 网易 163 / 126 / yeah 网页邮箱的邮件列表是固定行高的虚拟列表：行元素
  // 带 sign="letter" 且用绝对定位/虚拟滚动计算位置。往行内塞译文会改变
  // 行高并打乱虚拟列表的定位，导致英文主题所在的行消失或错位，因此这些
  // 行不参与整页翻译（邮件正文在独立的 iframe 里，仍会正常翻译）。
  const NETEASE_MAIL_HOST = /(^|\.)(mail\.163\.com|mail\.126\.com|mail\.yeah\.net)$/i;
  function isProtectedVirtualListText(node) {
    if (!NETEASE_MAIL_HOST.test(location.hostname)) return false;
    return Boolean(node.closest?.('[sign="letter"]'));
  }

  function isMathElement(element) {
    return Boolean(element?.matches?.(MATH_SELECTOR));
  }

  /**
   * Build the text sent to the model for one block.
   *
   * Every formula (inline or standing on its own line) is replaced by a
   * [[MATH_n]] placeholder so the model keeps its position. The translation
   * renders each placeholder as the literal text "[公式]" instead of trying to
   * clone MathJax's rendered DOM into the translated sentence.
   */
  function extractBlockContent(root) {
    const parts = [];
    const math = [];
    let mathIndex = 0;
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue || "");
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el.matches("[data-blt-translation], bilingual-lens-ui, bilingual-lens-captions")) return;
      if (el.matches(MATH_SOURCE_SELECTOR)) return;
      if (isMathElement(el)) {
        mathIndex += 1;
        const token = `[[MATH_${mathIndex}]]`;
        math.push({ token, element: el });
        parts.push(token);
        return;
      }
      if (el.matches(PAGE_SKIP_SELECTOR)) return;
      if (el.tagName === "BR") {
        parts.push(" ");
        return;
      }
      try {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return;
      } catch {
        // Treat elements without computed style as visible.
      }
      for (const child of el.childNodes) walk(child);
    };
    for (const child of root.childNodes) walk(child);
    return {
      text: parts.join("").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim(),
      math
    };
  }

  function nearestBlockContainer(element, displayCache) {
    let current = element;
    while (current && current !== document.documentElement) {
      let display = displayCache.get(current);
      if (display === undefined) {
        display = getComputedStyle(current).display;
        displayCache.set(current, display);
      }
      if (display === "none") return null;
      if (isBlockLevelDisplay(display)) return current;
      current = current.parentElement;
    }
    return null;
  }

  function hasBlockLevelChild(element, displayCache) {
    for (const child of element.children) {
      if (child.matches(PAGE_SKIP_SELECTOR)) continue;
      // MathJax's hidden MathML source must not count as a block-level child;
      // otherwise every Wikipedia paragraph containing a formula is skipped.
      if (child.matches(MATH_SOURCE_SELECTOR)) continue;
      // Math wrappers can compute to display:block (and display:block math).
      // They are handled as formula placeholders, not as separate text blocks.
      if (isMathElement(child)) continue;
      if (!child.textContent || !child.textContent.trim()) continue;
      let display = displayCache.get(child);
      if (display === undefined) {
        display = getComputedStyle(child).display;
        displayCache.set(child, display);
      }
      if (display === "none" || display === "contents") continue;
      if (isBlockLevelDisplay(display) && child.getClientRects().length > 0) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Display mode + auto-translate rules                                 */
  /* ------------------------------------------------------------------ */

  function normalizeDisplayMode(value) {
    return value === "only" || value === "smart" ? value : "bilingual";
  }

  function normalizeSmartShortMode(value) {
    return value === "translate" ? "translate" : "original";
  }

  function normalizeSmartWordCount(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 3;
    return Math.min(30, Math.max(1, Math.round(numeric)));
  }

  function normalizeSmartWordLength(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 10;
    return Math.min(100, Math.max(1, Math.round(numeric)));
  }

  /**
   * 智能处理判定：整段不超过 smartWordCount 个单词，且每个单词的字符数都
   * 小于 smartWordLength 时算作短文本。
   */
  function isSmartShortText(text) {
    const plain = text.replace(/\[\[MATH_\d+\]\]/g, " ").replace(/\s+/g, " ").trim();
    if (!plain) return false;
    const words = plain.match(/\p{L}[\p{L}\p{N}'’_-]*/gu) || [];
    if (words.length === 0) return false;
    if (words.length > normalizeSmartWordCount(settings.smartWordCount)) return false;
    const maxLength = normalizeSmartWordLength(settings.smartWordLength);
    return words.every((word) => Array.from(word).length < maxLength);
  }

  function targetIsChinese() {
    const code = String(page.targetLang || settings.targetLang || "").toLowerCase();
    return code === "zh" || code.startsWith("zh-");
  }

  /** Target Chinese + source already Chinese: keep the original, do not translate. */
  function isMostlyChineseText(text) {
    let letters = 0;
    let han = 0;
    let kana = 0;
    for (const ch of text) {
      if (!/\p{L}/u.test(ch)) continue;
      letters += 1;
      if (/\p{Script=Han}/u.test(ch)) han += 1;
      else if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(ch)) kana += 1;
    }
    if (letters === 0) return false;
    if (kana >= 2) return false;
    return han / letters >= 0.5;
  }

  function siteMatchesRule(hostname, rule) {
    const clean = String(rule || "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^\*\./, "")
      .replace(/\/.*$/, "");
    if (!clean || !hostname) return false;
    return hostname === clean || hostname.endsWith(`.${clean}`);
  }

  function pageLanguageBase() {
    return String(document.documentElement.lang || "").trim().toLowerCase().split(/[-_]/)[0] || "";
  }

  /**
   * Site rules win over language rules. "Never" wins over "always".
   * Only automatically trigger for a page whose language differs from target.
   */
  function shouldAutoTranslatePage() {
    if (!isConfigured(settings)) return false;
    const host = String(location.hostname || "").toLowerCase();
    if (!host) return false;
    const targetBase = String(settings.targetLang || "").toLowerCase().split(/[-_]/)[0];
    const langBase = pageLanguageBase();
    if (langBase && targetBase && langBase === targetBase) return false;
    const never = Array.isArray(settings.neverTranslateSites) ? settings.neverTranslateSites : [];
    if (never.some((rule) => siteMatchesRule(host, rule))) return false;
    const sites = Array.isArray(settings.autoTranslateSites) ? settings.autoTranslateSites : [];
    if (sites.some((rule) => siteMatchesRule(host, rule))) return true;
    const languages = Array.isArray(settings.autoTranslateLanguages) ? settings.autoTranslateLanguages : [];
    if (!langBase) return false;
    return languages.some((value) => String(value || "").trim().toLowerCase().split(/[-_]/)[0] === langBase);
  }

  /**
   * Collect untranslated text blocks using layout-aware text-node grouping.
   *
   * Text nodes are assigned to their nearest block-level container, so plain
   * <p> pages and div/span-based SPAs both work. Inline formatting inside a
   * paragraph is translated as one unit; containers with nested block-level
   * children are left to those children to avoid scrambled reading order.
   */
  function collectPageBlocks(maxNew) {
    if (!document.body) return [];
    const groups = new Map();
    const displayCache = new WeakMap();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue;
      if (!value || !value.trim()) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      // MathML text is handled as an atomic placeholder by extractBlockContent.
      if (parent.closest(MATH_SELECTOR)) continue;
      if (isProtectedVirtualListText(parent)) continue;
      if (parent.closest(PAGE_SKIP_SELECTOR)) continue;
      const parentStyle = getComputedStyle(parent);
      if (parentStyle.display === "none" || parentStyle.visibility === "hidden") continue;
      if (parent.getClientRects().length === 0) continue;
      const block = nearestBlockContainer(parent, displayCache);
      if (!block || block === document.documentElement) continue;
      const blockDisplay = displayCache.get(block);
      // Direct text inside a flex/grid container cannot reliably receive an
      // appended block that sits *below* it without changing the host layout
      // (the new span would just become another flex/grid item). Such text is
      // almost always UI chrome (toolbars, badges, buttons), so leave it alone.
      if (blockDisplay === "flex" || blockDisplay === "inline-flex" || blockDisplay === "grid" || blockDisplay === "inline-grid") {
        continue;
      }
      if (block.closest(PAGE_SKIP_SELECTOR)) continue;
      if (block.dataset && block.dataset.bltState) continue;
      let nodes = groups.get(block);
      if (!nodes) {
        nodes = [];
        groups.set(block, nodes);
      }
      nodes.push(node);
    }

    const results = [];
    const displayMode = normalizeDisplayMode(settings.displayMode);
    const smartShortMode = normalizeSmartShortMode(settings.smartShortMode);
    for (const [block] of groups) {
      if (results.length >= maxNew) break;
      if (!block.isConnected) continue;
      if (block.closest(PAGE_SKIP_SELECTOR)) continue;
      if (block.dataset && block.dataset.bltState) continue;
      if (hasBlockLevelChild(block, displayCache)) continue;
      const style = getComputedStyle(block);
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (block.getClientRects().length === 0) continue;

      const content = extractBlockContent(block);
      const text = content.text;
      if (!text || text.length < 2) continue;
      if (!/\p{L}/u.test(text)) continue;
      if (text.length > MAX_BLOCK_CHARS) continue;
      // 原文已经是中文（且目标也是中文）时不再翻译，避免中文界面被重复一遍。
      if (targetIsChinese() && isMostlyChineseText(text)) continue;
      // 智能处理: leave short text untouched (default) or show translation only
      // for it. Longer blocks keep the normal bilingual layout.
      if (
        displayMode === "smart" &&
        smartShortMode === "original" &&
        isSmartShortText(text)
      ) {
        continue;
      }
      if (block === document.body && hasBlockLevelChild(block, displayCache)) continue;
      results.push({ el: block, text, math: content.math });
    }
    return results;
  }

  function batchPageItems(items) {
    const batches = [];
    let current = [];
    let chars = 0;
    for (const item of items) {
      if (
        current.length > 0 &&
        (current.length >= PAGE_BATCH_MAX_ITEMS || chars + item.text.length > PAGE_BATCH_MAX_CHARS)
      ) {
        batches.push(current);
        current = [];
        chars = 0;
      }
      current.push(item);
      chars += item.text.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
  }

  function publicPageState() {
    return {
      active: page.active,
      status: page.status,
      targetLang: page.targetLang || settings.targetLang,
      total: page.total,
      done: page.done,
      error: page.error,
      pageLang: String(document.documentElement.lang || "").trim().slice(0, 40),
      pageHost: String(location.hostname || "")
    };
  }

  function emitPageProgress() {
    updateFabState();
    // Sub-frames translate content only; the badge follows the top frame.
    if (!IS_TOP_FRAME) return;
    try {
      void chrome.runtime.sendMessage({ type: "PAGE_PROGRESS", state: publicPageState() }).catch(() => {});
    } catch {
      // Extension context can be invalidated during a reload; nothing to do.
    }
  }

  const FORMULA_PLACEHOLDER_TEXT = "[公式]";

  function appendFormulaPlaceholder(span) {
    const placeholder = document.createElement("span");
    placeholder.className = "blt-math-placeholder";
    placeholder.setAttribute("data-blt-math-placeholder", "1");
    placeholder.textContent = FORMULA_PLACEHOLDER_TEXT;
    span.appendChild(placeholder);
  }

  /**
   * Turn the model's [[MATH_n]] placeholders into visible "[公式]" tags. The
   * original formula stays untouched in the source paragraph above.
   */
  function fillTranslationWithMath(span, translation, math) {
    const knownTokens = new Set(math.map((entry) => entry.token));
    const usedTokens = new Set();
    const pattern = /\[\[MATH_\d+\]\]/g;
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(translation))) {
      if (match.index > lastIndex) {
        span.appendChild(document.createTextNode(translation.slice(lastIndex, match.index)));
      }
      if (knownTokens.has(match[0])) {
        appendFormulaPlaceholder(span);
        usedTokens.add(match[0]);
      } else {
        span.appendChild(document.createTextNode(match[0]));
      }
      lastIndex = pattern.lastIndex;
    }
    if (lastIndex < translation.length) {
      span.appendChild(document.createTextNode(translation.slice(lastIndex)));
    }
    // Safety net: if the model dropped a formula placeholder, still mark the
    // formula instead of silently losing it.
    for (const entry of math) {
      if (usedTokens.has(entry.token)) continue;
      span.appendChild(document.createTextNode(" "));
      appendFormulaPlaceholder(span);
    }
  }

  function makeTranslationSpan(translation, targetLang, math = []) {
    const span = document.createElement("span");
    span.setAttribute("data-blt-translation", "1");
    span.className = "blt-translation";
    span.setAttribute("translate", "no");
    span.setAttribute("lang", targetLang);
    span.setAttribute("dir", "auto");
    if (math.length > 0) {
      fillTranslationWithMath(span, translation, math);
    } else {
      span.textContent = translation;
    }
    return span;
  }

  /*
   * Some overlays (Wikipedia page previews, dropdown menus, tooltips) show
   * their content inside a box that clips on purpose: a small max-height or a
   * fixed height combined with overflow:hidden. Appending the translation in
   * place works, but the site's own clipping then hides it. When that happens,
   * relax just the clipping height and keep the original inline style so it
   * can be restored when the bilingual view is turned off.
   */
  const UNCLIP_STYLE_PROPS = ["max-height", "height"];
  const unclippedElements = new Map();

  function findClippingAncestor(block, span) {
    const spanRect = span.getBoundingClientRect();
    if (spanRect.height === 0) return null;
    let node = block;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.getClientRects().length > 0) {
        const style = getComputedStyle(node);
        if (style.overflowY === "hidden" || style.overflowY === "clip") {
          const rect = node.getBoundingClientRect();
          if (spanRect.bottom > rect.bottom + 1 || spanRect.top < rect.top - 1) return node;
        }
      }
      node = node.parentElement;
    }
    return null;
  }

  function relaxClipper(element) {
    if (!unclippedElements.has(element)) {
      unclippedElements.set(
        element,
        UNCLIP_STYLE_PROPS.map((prop) => ({
          prop,
          value: element.style.getPropertyValue(prop),
          priority: element.style.getPropertyPriority(prop)
        }))
      );
    }
    element.style.setProperty("max-height", "none", "important");
    element.style.setProperty("height", "auto", "important");
  }

  function revealClippedTranslation(block, span) {
    // A translation can sit inside several nested clipping boxes; relax only a
    // handful so a pathological layout cannot loop forever.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const clipper = findClippingAncestor(block, span);
      if (!clipper) break;
      relaxClipper(clipper);
    }
    // Popups come and go; do not keep detached nodes in this bookkeeping map.
    if (unclippedElements.size > 40) {
      for (const element of unclippedElements.keys()) {
        if (!element.isConnected) unclippedElements.delete(element);
      }
    }
  }

  function restoreUnclippedElements() {
    for (const [element, original] of unclippedElements) {
      if (!element.isConnected) continue;
      for (const { prop, value, priority } of original) {
        if (value) element.style.setProperty(prop, value, priority);
        else element.style.removeProperty(prop);
      }
    }
    unclippedElements.clear();
  }

  function insertPageTranslation(element, translation, math = [], { replace = false } = {}) {
    const span = makeTranslationSpan(translation, page.targetLang || settings.targetLang, math);
    // Per product requirement: the translation always sits directly below the
    // original text, inheriting that block's typography and color. The CSS is
    // intentionally transparent so it reads as one continuous passage.
    if (replace) {
      // "仅译文" and smart mode's short-translation option: tuck the original
      // content into a hidden wrapper instead of deleting it, so switching
      // back to bilingual mode can restore the exact original DOM.
      const original = document.createElement("span");
      original.setAttribute("data-blt-original", "1");
      while (element.firstChild) original.appendChild(element.firstChild);
      element.appendChild(original);
    }
    element.appendChild(span);
    revealClippedTranslation(element, span);
    return span;
  }

  function removePageTranslations() {
    document.querySelectorAll("[data-blt-translation]").forEach((node) => node.remove());
    document.querySelectorAll("[data-blt-original]").forEach((wrapper) => {
      if (wrapper.parentNode) wrapper.replaceWith(...wrapper.childNodes);
    });
    document.querySelectorAll("[data-blt-state]").forEach((element) => {
      element.removeAttribute("data-blt-state");
    });
    restoreUnclippedElements();
  }

  function schedulePageScan() {
    if (!page.active || page.autoPaused) return;
    clearTimeout(page.scanTimer);
    page.scanTimer = window.setTimeout(() => {
      page.scanTimer = 0;
      if (page.active && !page.autoPaused) {
        void processPageQueue();
      }
    }, PAGE_SCAN_DEBOUNCE_MS);
  }

  function attachPageObserver() {
    if (page.observer) return;
    page.observer = new MutationObserver((mutations) => {
      if (!page.active || page.autoPaused) return;
      let relevant = false;
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          const parent = mutation.target.parentElement;
          if (!parent || parent.closest("[data-blt-translation], bilingual-lens-ui, bilingual-lens-captions")) {
            continue;
          }
          relevant = true;
          break;
        }
        if (
          mutation.target &&
          mutation.target.nodeType === Node.ELEMENT_NODE &&
          mutation.target.closest("[data-blt-translation], bilingual-lens-ui, bilingual-lens-captions")
        ) {
          continue;
        }
        for (const added of mutation.addedNodes) {
          if (added.nodeType === Node.ELEMENT_NODE) {
            if (added.closest("[data-blt-translation], bilingual-lens-ui, bilingual-lens-captions")) {
              continue;
            }
            relevant = true;
            break;
          }
          if (added.nodeType === Node.TEXT_NODE && added.nodeValue && added.nodeValue.trim()) {
            const addedParent = added.parentElement;
            if (addedParent && addedParent.closest("[data-blt-translation]")) continue;
            relevant = true;
            break;
          }
        }
        if (relevant) break;
      }
      if (relevant) schedulePageScan();
    });
    page.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  function processPageQueue() {
    if (!page.active) return Promise.resolve();
    if (page.running) {
      page.rerun = true;
      return page.running;
    }
    const runToken = page.token;
    const run = (async () => {
      // Yield once so `page.running` is assigned before an empty scan can
      // finish synchronously and reach the finally block. Without this, a
      // rescan that finds nothing throws "Cannot access 'run' before
      // initialization" and callers never learn that the queue is idle.
      await Promise.resolve();
      try {
        do {
          page.rerun = false;
          if (!page.active || page.token !== runToken) return;
          const remaining = MAX_BLOCKS_PER_PAGE - page.total;
          if (remaining <= 0) break;
          const items = collectPageBlocks(remaining);
          if (items.length === 0) break;
          page.total += items.length;
          page.status = "translating";
          emitPageProgress();
          const displayMode = normalizeDisplayMode(settings.displayMode);
          const smartShortMode = normalizeSmartShortMode(settings.smartShortMode);
          const batches = batchPageItems(items);
          for (const batch of batches) {
            if (!page.active || page.token !== runToken) return;
            let response;
            try {
              response = await translateViaBackground(
                batch.map((item) => item.text),
                page.targetLang,
                "page"
              );
            } catch (error) {
              for (const item of batch) {
                if (item.el.isConnected) item.el.dataset.bltState = "failed";
              }
              throw error;
            }
            if (!page.active || page.token !== runToken) return;
            batch.forEach((item, index) => {
              if (!item.el.isConnected) return;
              const translation = String(response.translations[index] || "").trim();
              if (!translation) {
                item.el.dataset.bltState = "failed";
                return;
              }
              const replace =
                displayMode === "only" ||
                (displayMode === "smart" &&
                  smartShortMode === "translate" &&
                  isSmartShortText(item.text));
              insertPageTranslation(item.el, translation, item.math || [], { replace });
              item.el.dataset.bltState = "done";
              page.done += 1;
            });
            emitPageProgress();
          }
          if (page.total >= MAX_BLOCKS_PER_PAGE && !page.limitToastShown) {
            page.limitToastShown = true;
            if (collectPageBlocks(1).length > 0) {
              showToast(`页面较长，本次最多翻译前 ${MAX_BLOCKS_PER_PAGE} 段。`, { duration: 4200 });
            }
          }
        } while (page.active && page.token === runToken && page.rerun);
        if (page.active && page.token === runToken) {
          page.status = "done";
          page.error = null;
          page.autoPaused = false;
          emitPageProgress();
        }
      } catch (error) {
        if (!page.active || page.token !== runToken) return;
        page.status = "error";
        page.error = friendlyError(error);
        page.autoPaused = true;
        emitPageProgress();
        showToast(`页面翻译失败：${page.error}`, {
          type: "error",
          actionLabel: "打开设置",
          onAction: () => void openOptionsPage(),
          duration: 6500
        });
      } finally {
        if (page.running === run) page.running = null;
      }
    })();
    page.running = run;
    return run;
  }

  async function startPageTranslation() {
    await loadSettings();
    if (page.active) {
      stopPageTranslation({ silent: true });
    }
    const issue = settingsIssue(settings);
    if (issue) {
      showToast(`${issue}。请点击扩展图标，在「设置」中完成配置。`, {
        type: "error",
        actionLabel: "打开设置",
        onAction: () => void openOptionsPage(),
        duration: 6000
      });
      return { ok: false, error: { code: "NOT_CONFIGURED", message: issue } };
    }
    page.active = true;
    page.status = "translating";
    page.targetLang = settings.targetLang;
    page.total = 0;
    page.done = 0;
    page.error = null;
    page.autoPaused = false;
    page.rerun = false;
    page.limitToastShown = false;
    page.token += 1;
    attachPageObserver();
    emitPageProgress();
    void processPageQueue();
    return { ok: true, state: publicPageState() };
  }

  function stopPageTranslation({ silent = false } = {}) {
    page.active = false;
    page.token += 1;
    page.status = "idle";
    page.error = null;
    page.autoPaused = false;
    page.rerun = false;
    page.total = 0;
    page.done = 0;
    clearTimeout(page.scanTimer);
    page.scanTimer = 0;
    if (page.observer) {
      page.observer.disconnect();
      page.observer = null;
    }
    page.running = null;
    removePageTranslations();
    if (!silent) emitPageProgress();
  }

  async function restartPageTranslation() {
    stopPageTranslation({ silent: true });
    return startPageTranslation();
  }

  /* ------------------------------------------------------------------ */
  /* Manual rescan ("补译"), bound to a user-configurable shortcut       */
  /* ------------------------------------------------------------------ */

  /**
   * Manual "rescan the current view" pass. New nodes are already picked up by
   * the MutationObserver, but content that was merely re-shown (a dropdown
   * getting a .show class, a tab switching from display:none) only exists in
   * the DOM as an attribute change. The rescan-page command catches those
   * without reloading or restarting the translation.
   */
  async function rescanCurrentScreen() {
    await loadSettings();
    const issue = settingsIssue(settings);
    if (issue) {
      showToast(`${issue}。请点击扩展图标，在「设置」中完成配置。`, {
        type: "error",
        actionLabel: "打开设置",
        onAction: () => void openOptionsPage(),
        duration: 6000
      });
      return;
    }
    if (!page.active) {
      void startPageTranslation();
      return;
    }
    if (page.status === "error") {
      void restartPageTranslation();
      return;
    }
    const before = page.done;
    await processPageQueue();
    if (!page.active || page.status === "error") return;
    const added = page.done - before;
    if (added > 0) {
      showToast(`已补译 ${added} 段。`);
    } else if (page.total >= MAX_BLOCKS_PER_PAGE) {
      showToast(`页面较长，本次最多翻译 ${MAX_BLOCKS_PER_PAGE} 段。`, { duration: 4200 });
    } else {
      showToast("当前没有发现未翻译的内容。");
    }
  }

  /* ------------------------------------------------------------------ */
  /* In-page shortcuts (user configured in the popup, not via Edge)       */
  /* ------------------------------------------------------------------ */

  const SHORTCUT_TAP_WINDOW_MS = 600;
  let shortcutTapKey = "";
  let shortcutTapCount = 0;
  let shortcutTapAt = 0;

  function isModifierShortcutKey(key) {
    return key === "Control" || key === "Alt" || key === "Shift" || key === "Meta";
  }

  function resetShortcutTap() {
    shortcutTapKey = "";
    shortcutTapCount = 0;
  }

  function isEditableShortcutTarget(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], [role='textbox']")
    );
  }

  function comboShortcutMatches(shortcut, event) {
    return (
      shortcut.type === "combo" &&
      shortcut.code === event.code &&
      Boolean(shortcut.ctrl) === event.ctrlKey &&
      Boolean(shortcut.alt) === event.altKey &&
      Boolean(shortcut.shift) === event.shiftKey &&
      Boolean(shortcut.meta) === event.metaKey
    );
  }

  async function runShortcutAction(action) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: action === "rescan" ? "RESCAN_ACTIVE_TAB" : "TOGGLE_ACTIVE_TAB"
      });
      if (!response?.ok) {
        if (action === "rescan") void rescanCurrentScreen();
        else void togglePageTranslation();
      }
    } catch {
      if (action === "rescan") void rescanCurrentScreen();
      else void togglePageTranslation();
    }
  }

  function onShortcutKeyDown(event) {
    if (event.isComposing) return;
    if (isEditableShortcutTarget(event.target)) {
      resetShortcutTap();
      return;
    }
    const shortcuts = normalizeShortcutSettings(settings.shortcuts);

    if (!isModifierShortcutKey(event.key) && (event.ctrlKey || event.altKey || event.metaKey)) {
      resetShortcutTap();
      if (event.repeat) return;
      for (const action of ["toggle", "rescan"]) {
        const shortcut = shortcuts[action];
        if (shortcut && comboShortcutMatches(shortcut, event)) {
          event.preventDefault();
          event.stopPropagation();
          runShortcutAction(action);
          return;
        }
      }
      return;
    }

    if (isModifierShortcutKey(event.key)) {
      if (event.repeat) return;
      const otherHeld =
        (event.key !== "Control" && event.ctrlKey) ||
        (event.key !== "Alt" && event.altKey) ||
        (event.key !== "Shift" && event.shiftKey) ||
        (event.key !== "Meta" && event.metaKey);
      if (otherHeld) {
        resetShortcutTap();
        return;
      }
      const now = performance.now();
      if (shortcutTapKey === event.key && now - shortcutTapAt <= SHORTCUT_TAP_WINDOW_MS) {
        shortcutTapCount += 1;
      } else {
        shortcutTapKey = event.key;
        shortcutTapCount = 1;
      }
      shortcutTapAt = now;
      for (const action of ["toggle", "rescan"]) {
        const shortcut = shortcuts[action];
        if (
          shortcut &&
          shortcut.type === "tap" &&
          shortcut.key === event.key &&
          shortcut.count === shortcutTapCount
        ) {
          event.preventDefault();
          event.stopPropagation();
          resetShortcutTap();
          runShortcutAction(action);
          return;
        }
      }
      return;
    }

    if (event.repeat) return;
    // Any non-modifier key (without Ctrl/Alt/Meta) can also be a double or
    // triple tap shortcut, e.g. J, J or Space, Space, Space.
    const tapId = event.code || event.key;
    const plainTapNow = performance.now();
    if (shortcutTapKey === tapId && plainTapNow - shortcutTapAt <= SHORTCUT_TAP_WINDOW_MS) {
      shortcutTapCount += 1;
    } else {
      shortcutTapKey = tapId;
      shortcutTapCount = 1;
    }
    shortcutTapAt = plainTapNow;
    for (const action of ["toggle", "rescan"]) {
      const shortcut = shortcuts[action];
      if (
        shortcut &&
        shortcut.type === "tap" &&
        shortcut.key === tapId &&
        shortcut.count === shortcutTapCount
      ) {
        event.preventDefault();
        event.stopPropagation();
        resetShortcutTap();
        runShortcutAction(action);
        return;
      }
    }
  }

  document.addEventListener("keydown", onShortcutKeyDown, true);
  document.addEventListener("pointerdown", resetShortcutTap, true);
  window.addEventListener("blur", resetShortcutTap);

  /* ------------------------------------------------------------------ */
  /* Video subtitles — ONLY videos that already expose captions          */
  /* ------------------------------------------------------------------ */

  const SUBTITLE_CACHE_MAX = 2500;
  const SUBTITLE_MAX_WINDOW_CUES = 20;
  const subtitles = {
    enabled: false,
    lang: null,
    epoch: 0,
    cache: new Map(),
    sessions: new Map(), // HTMLVideoElement -> session
    tickerId: 0,
    scanInterval: 0,
    errorCooldownUntil: 0,
    lastErrorText: "",
    lastToastAt: 0,
    domActive: false
  };

  const SUBTITLE_OVERLAY_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .blt-sub-wrap {
      position: absolute;
      left: 0;
      right: 0;
      bottom: var(--blt-sub-bottom, 56px);
      display: flex;
      justify-content: center;
      padding: 0 18px;
      pointer-events: none;
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      text-align: center;
    }
    .blt-sub-wrap[hidden] { display: none !important; }
    .blt-sub-stack {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 5px;
      max-width: min(94%, 980px);
    }
    .blt-sub-orig {
      max-width: 100%;
      padding: 2px 11px;
      border-radius: 8px;
      background: rgba(5, 12, 24, 0.54);
      color: rgba(255, 255, 255, 0.93);
      font-size: calc(var(--blt-sub-font, 28px) * 0.74);
      font-weight: 500;
      line-height: 1.42;
      letter-spacing: 0.01em;
      text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .blt-sub-trans {
      display: flex;
      align-items: stretch;
      gap: 9px;
      max-width: 100%;
      padding: 5px 15px 6px 11px;
      border: 1px solid rgba(94, 234, 212, 0.24);
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(10, 20, 40, 0.88), rgba(9, 80, 79, 0.86));
      color: #ffffff;
      font-size: var(--blt-sub-font, 28px);
      font-weight: 600;
      line-height: 1.46;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.34);
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(9px) saturate(1.2);
      -webkit-backdrop-filter: blur(9px) saturate(1.2);
    }
    .blt-sub-accent {
      flex: 0 0 3px;
      width: 3px;
      border-radius: 3px;
      background: linear-gradient(180deg, #5eead4, #60a5fa);
    }
    .blt-sub-text {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      text-align: left;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .blt-sub-trans.is-loading {
      opacity: 0.84;
      border-color: rgba(147, 197, 253, 0.16);
      background: rgba(8, 15, 30, 0.58);
      font-weight: 500;
      box-shadow: none;
    }
    .blt-sub-trans.is-loading .blt-sub-accent {
      background: linear-gradient(180deg, #93c5fd, rgba(147, 197, 253, 0.25));
      animation: blt-sub-pulse 1.1s ease-in-out infinite;
    }
    .blt-sub-trans.is-error {
      border-color: rgba(253, 230, 138, 0.24);
      background: rgba(60, 35, 9, 0.72);
      font-weight: 500;
    }
    .blt-sub-trans.is-error .blt-sub-accent { background: #fbbf24; }
    .blt-sub-trans.is-error .blt-sub-text { color: #fde68a; }
    @keyframes blt-sub-pulse {
      0%, 100% { opacity: 0.45; }
      50% { opacity: 1; }
    }
  `;

  const SUBTITLE_OVERLAY_MARKUP = `
    <div class="blt-sub-wrap" hidden>
      <div class="blt-sub-stack">
        <div class="blt-sub-orig"></div>
        <div class="blt-sub-trans">
          <span class="blt-sub-accent" aria-hidden="true"></span>
          <span class="blt-sub-text"></span>
        </div>
      </div>
    </div>
  `;

  /**
   * A per-video overlay. It is fixed to the video's bounding box in normal
   * mode, and is moved into the fullscreen subtree while a player wrapper is
   * fullscreen (so it remains visible above the video).
   */
  class SubtitleOverlay {
    constructor(video) {
      this.video = video;
      this.visible = false;
      this.host = document.createElement("bilingual-lens-captions");
      this.host.setAttribute("data-blt-subtitle-overlay", "1");
      this.host.style.setProperty("all", "initial", "important");
      this.host.style.setProperty("position", "fixed", "important");
      this.host.style.setProperty("top", "0", "important");
      this.host.style.setProperty("left", "0", "important");
      this.host.style.setProperty("width", "0", "important");
      this.host.style.setProperty("height", "0", "important");
      this.host.style.setProperty("margin", "0", "important");
      this.host.style.setProperty("padding", "0", "important");
      this.host.style.setProperty("border", "0", "important");
      this.host.style.setProperty("overflow", "visible", "important");
      this.host.style.setProperty("display", "none", "important");
      this.host.style.setProperty("pointer-events", "none", "important");
      this.host.style.setProperty("z-index", "2147483640", "important");
      this.shadow = this.host.attachShadow({ mode: "open" });
      this.shadow.innerHTML = `<style>${SUBTITLE_OVERLAY_CSS}</style>${SUBTITLE_OVERLAY_MARKUP}`;
      this.wrap = this.shadow.querySelector(".blt-sub-wrap");
      this.original = this.shadow.querySelector(".blt-sub-orig");
      this.translation = this.shadow.querySelector(".blt-sub-trans");
      this.translationText = this.shadow.querySelector(".blt-sub-text");
      document.documentElement.appendChild(this.host);
    }

    setHost(property, value) {
      this.host.style.setProperty(property, value, "important");
    }

    show(payload) {
      this.visible = true;
      this.wrap.hidden = false;
      this.original.textContent = payload.original || "";
      if (payload.translation) {
        this.translation.className = "blt-sub-trans";
        this.translationText.textContent = payload.translation;
      } else if (payload.error) {
        this.translation.className = "blt-sub-trans is-error";
        this.translationText.textContent = payload.error;
      } else {
        this.translation.className = "blt-sub-trans is-loading";
        this.translationText.textContent = "DeepSeek 翻译中…";
      }
      ensureSubtitleTicker();
    }

    hide() {
      this.visible = false;
      if (this.wrap) this.wrap.hidden = true;
      this.setHost("display", "none");
    }

    position() {
      if (!this.visible || !this.video.isConnected) {
        this.setHost("display", "none");
        return;
      }
      const rect = this.video.getBoundingClientRect();
      if (
        rect.width < 2 ||
        rect.height < 2 ||
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth
      ) {
        this.setHost("display", "none");
        return;
      }
      const fullscreen = document.fullscreenElement;
      if (fullscreen && fullscreen === this.video) {
        // A bare <video> in the browser's top layer cannot contain DOM children.
        // Keep native captions visible in this restricted case.
        this.setHost("display", "none");
        return;
      }
      if (fullscreen && fullscreen.contains(this.video)) {
        if (this.host.parentElement !== fullscreen) fullscreen.appendChild(this.host);
        const frame = fullscreen.getBoundingClientRect();
        this.setHost("position", "absolute");
        this.setHost("left", `${Math.round(rect.left - frame.left)}px`);
        this.setHost("top", `${Math.round(rect.top - frame.top)}px`);
      } else {
        if (this.host.parentElement !== document.documentElement) {
          document.documentElement.appendChild(this.host);
        }
        this.setHost("position", "fixed");
        this.setHost("left", `${Math.round(rect.left)}px`);
        this.setHost("top", `${Math.round(rect.top)}px`);
      }
      this.setHost("width", `${Math.round(rect.width)}px`);
      this.setHost("height", `${Math.round(rect.height)}px`);
      this.setHost("display", "block");

      const fontSize = clamp(Math.round(rect.height * 0.032) + 5, 14, 34);
      const bottom = clamp(Math.round(rect.height * 0.1), 64, 130);
      this.host.style.setProperty("--blt-sub-font", `${fontSize}px`);
      this.host.style.setProperty("--blt-sub-bottom", `${bottom}px`);
    }

    destroy() {
      this.visible = false;
      this.host.remove();
    }
  }

  function ensureSubtitleTicker() {
    if (!subtitles.enabled || subtitles.tickerId) return;
    subtitles.tickerId = requestAnimationFrame(subtitleTick);
  }

  function subtitleTick() {
    subtitles.tickerId = 0;
    if (!subtitles.enabled) return;
    let keepGoing = Boolean(subtitles.domActive);
    for (const session of subtitles.sessions.values()) {
      if (session.overlay) session.overlay.position();
      if (session.tracks.size > 0) keepGoing = true;
    }
    if (subtitles.domActive) positionDomSubtitleOverlay();
    if (keepGoing) subtitles.tickerId = requestAnimationFrame(subtitleTick);
  }

  function trimSubtitleCache() {
    while (subtitles.cache.size > SUBTITLE_CACHE_MAX) {
      const oldest = subtitles.cache.keys().next().value;
      subtitles.cache.delete(oldest);
    }
  }

  /** Convert WebVTT/HTML-ish cue markup into safe plain text. */
  function cueTextToPlain(raw) {
    let text = String(raw ?? "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\d{2}:\d{2}(?::\d{2})?[.,]\d{3}>/g, "");
    try {
      const doc = new DOMParser().parseFromString(`<!doctype html><body>${text}</body>`, "text/html");
      if (doc.body) text = doc.body.textContent || "";
    } catch {
      text = text.replace(/<[^>]*>/g, "");
    }
    return text
      .replace(/\u00a0/g, " ")
      .split(/\n+/)
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  function cueText(cue) {
    if (!cue) return "";
    try {
      return cueTextToPlain(cue.text);
    } catch {
      return "";
    }
  }

  function activeTextsForSession(session) {
    const texts = [];
    const seen = new Set();
    for (const track of session.tracks) {
      if (track.mode !== "showing") continue;
      let cues = null;
      try {
        cues = track.activeCues;
      } catch {
        cues = null;
      }
      if (!cues) continue;
      for (let index = 0; index < cues.length; index += 1) {
        const text = cueText(cues[index]);
        if (text && !seen.has(text)) {
          seen.add(text);
          texts.push(text);
        }
      }
    }
    return texts;
  }

  function updateSessionOverlay(session) {
    if (!subtitles.enabled || !session.overlay) return;
    const texts = activeTextsForSession(session);
    if (texts.length === 0) {
      session.currentKey = null;
      session.overlay.hide();
      return;
    }
    const key = texts.join("\n");
    session.currentKey = key;
    const translation = subtitles.cache.get(key);
    if (translation) {
      session.overlay.show({ original: key, translation });
    } else {
      const errorActive =
        Boolean(subtitles.lastErrorText) && Date.now() < subtitles.errorCooldownUntil;
      session.overlay.show(
        errorActive
          ? { original: key, error: "翻译暂时不可用，稍后重试" }
          : { original: key, loading: true }
      );
      scheduleSubtitlePrefetch(session);
    }
  }

  function collectSubtitleWindowTexts(session) {
    const ordered = [];
    const seen = new Set();
    const push = (text) => {
      if (!text || seen.has(text) || subtitles.cache.has(text)) return;
      seen.add(text);
      ordered.push(text);
    };
    const current = activeTextsForSession(session);
    if (current.length) push(current.join("\n"));

    for (const track of session.tracks) {
      if (track.mode !== "showing") continue;
      let cues = null;
      try {
        cues = track.cues ? Array.from(track.cues) : null;
      } catch {
        cues = null;
      }
      if (!cues || cues.length === 0) continue;
      let start = 0;
      const activeCues = track.activeCues;
      if (activeCues && activeCues.length > 0) {
        const index = cues.indexOf(activeCues[0]);
        if (index >= 0) start = index;
      } else {
        const now = session.video.currentTime || 0;
        const found = cues.findIndex((cue) => cue.endTime >= now);
        start = found >= 0 ? found : Math.max(0, cues.length - 1);
      }
      const begin = Math.max(0, start - 1);
      const end = Math.min(cues.length, start + SUBTITLE_MAX_WINDOW_CUES);
      for (let index = begin; index < end; index += 1) {
        push(cueText(cues[index]));
      }
      break; // The first showing track is the primary one for prefetching.
    }
    return ordered;
  }

  function batchSubtitleTexts(texts) {
    const batches = [];
    let current = [];
    let chars = 0;
    for (const text of texts) {
      if (current.length > 0 && (current.length >= 8 || chars + text.length > 2200)) {
        batches.push(current);
        current = [];
        chars = 0;
      }
      current.push(text);
      chars += text.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
  }

  function scheduleSubtitlePrefetch(session) {
    if (!subtitles.enabled || !session || session.prefetching) {
      if (session) session.prefetchAgain = true;
      return;
    }
    if (Date.now() < subtitles.errorCooldownUntil) return;
    const missing = collectSubtitleWindowTexts(session);
    if (missing.length === 0) return;
    session.prefetching = true;
    session.prefetchAgain = false;
    const requestLang = subtitles.lang;
    const requestEpoch = subtitles.epoch;

    (async () => {
      try {
        for (const batch of batchSubtitleTexts(missing)) {
          if (!subtitles.enabled || !session.video.isConnected || requestEpoch !== subtitles.epoch) return;
          const response = await translateViaBackground(batch, requestLang, "subtitles");
          if (requestEpoch !== subtitles.epoch) return;
          batch.forEach((source, index) => {
            const translated = String(response.translations[index] || "").trim();
            if (translated) {
              subtitles.cache.set(source, translated);
            }
          });
          trimSubtitleCache();
          updateSessionOverlay(session);
        }
        subtitles.lastErrorText = "";
        subtitles.errorCooldownUntil = 0;
      } catch (error) {
        if (requestEpoch !== subtitles.epoch || !subtitles.enabled) return;
        subtitles.lastErrorText = friendlyError(error);
        subtitles.errorCooldownUntil = Date.now() + 4500;
        if (Date.now() - subtitles.lastToastAt > 8000) {
          subtitles.lastToastAt = Date.now();
          showToast(`字幕翻译失败：${subtitles.lastErrorText}`, {
            type: "error",
            actionLabel: "打开设置",
            onAction: () => void openOptionsPage(),
            duration: 6000
          });
        }
        updateSessionOverlay(session);
      } finally {
        session.prefetching = false;
        if (session.prefetchAgain && subtitles.enabled && session.video.isConnected) {
          session.prefetchAgain = false;
          scheduleSubtitlePrefetch(session);
        }
      }
    })();
  }

  function detachSessionTrack(session, track) {
    const handler = session.trackHandlers.get(track);
    if (handler) {
      try {
        track.removeEventListener("cuechange", handler);
      } catch {
        // Ignore detached tracks.
      }
      session.trackHandlers.delete(track);
    }
  }

  function syncSubtitleSession(session) {
    const video = session.video;
    if (!video.isConnected || !subtitles.enabled) {
      destroySubtitleSession(session);
      return;
    }
    const showing = new Set();
    let list = null;
    try {
      list = video.textTracks;
    } catch {
      list = null;
    }
    if (list) {
      for (let index = 0; index < list.length; index += 1) {
        const track = list[index];
        if (!track) continue;
        if (track.kind !== "subtitles" && track.kind !== "captions") continue;
        if (track.mode === "showing") showing.add(track);
      }
    }

    for (const track of Array.from(session.tracks)) {
      if (!showing.has(track)) {
        detachSessionTrack(session, track);
        session.tracks.delete(track);
      }
    }
    for (const track of showing) {
      if (session.tracks.has(track)) continue;
      session.tracks.add(track);
      const handler = () => {
        if (!session.tracks.has(track)) return;
        updateSessionOverlay(session);
        scheduleSubtitlePrefetch(session);
      };
      try {
        track.addEventListener("cuechange", handler);
      } catch {
        // Ignore non-event tracks.
      }
      session.trackHandlers.set(track, handler);
    }

    if (session.tracks.size > 0) {
      video.classList.add("blt-captions-active");
      ensureSubtitleTicker();
    } else {
      video.classList.remove("blt-captions-active");
      session.currentKey = null;
      if (session.overlay) session.overlay.hide();
    }
    updateSessionOverlay(session);
    scheduleSubtitlePrefetch(session);
  }

  function createSubtitleSession(video) {
    const session = {
      video,
      tracks: new Set(),
      trackHandlers: new Map(),
      overlay: new SubtitleOverlay(video),
      prefetching: false,
      prefetchAgain: false,
      currentKey: null,
      onListChange: null
    };
    session.onListChange = () => syncSubtitleSession(session);
    try {
      video.textTracks.addEventListener("change", session.onListChange);
      video.textTracks.addEventListener("addtrack", session.onListChange);
      video.textTracks.addEventListener("removetrack", session.onListChange);
    } catch {
      // Fall back to the periodic scan if a browser lacks these events.
    }
    subtitles.sessions.set(video, session);
    syncSubtitleSession(session);
    return session;
  }

  function destroySubtitleSession(session) {
    const video = session.video;
    for (const track of Array.from(session.tracks)) {
      detachSessionTrack(session, track);
    }
    session.tracks.clear();
    try {
      video.classList.remove("blt-captions-active");
      video.textTracks.removeEventListener("change", session.onListChange);
      video.textTracks.removeEventListener("addtrack", session.onListChange);
      video.textTracks.removeEventListener("removetrack", session.onListChange);
    } catch {
      // Ignore.
    }
    if (session.overlay) session.overlay.destroy();
    subtitles.sessions.delete(video);
  }

  function scanSubtitleVideos() {
    if (!subtitles.enabled) return;
    const videos = Array.from(document.querySelectorAll("video"));
    const seen = new Set(videos);
    for (const video of videos) {
      const existing = subtitles.sessions.get(video);
      if (existing) {
        syncSubtitleSession(existing);
      } else {
        createSubtitleSession(video);
      }
    }
    for (const session of Array.from(subtitles.sessions.values())) {
      if (!seen.has(session.video) || !session.video.isConnected) {
        destroySubtitleSession(session);
      }
    }
    syncDomSubtitleEngine();
  }

  function ensureSubtitleEngine() {
    const wanted = Boolean(settings.subtitleEnabled && isConfigured(settings));
    if (!wanted) {
      stopSubtitleEngine();
      return;
    }
    if (!subtitles.enabled) {
      subtitles.enabled = true;
      subtitles.epoch += 1;
      subtitles.lang = settings.targetLang;
      subtitles.cache.clear();
      subtitles.errorCooldownUntil = 0;
      subtitles.lastErrorText = "";
      startDomSubtitleEngine();
      scanSubtitleVideos();
      subtitles.scanInterval = window.setInterval(scanSubtitleVideos, 1500);
      return;
    }
    if (subtitles.lang !== settings.targetLang) {
      subtitles.lang = settings.targetLang;
      subtitles.epoch += 1;
      subtitles.cache.clear();
      subtitles.errorCooldownUntil = 0;
      subtitles.lastErrorText = "";
      for (const session of subtitles.sessions.values()) {
        session.prefetchAgain = false;
        updateSessionOverlay(session);
        scheduleSubtitlePrefetch(session);
      }
      resetDomSubtitleLanguage();
    }
  }

  function stopSubtitleEngine() {
    if (
      !subtitles.enabled &&
      subtitles.sessions.size === 0 &&
      !subtitles.scanInterval &&
      !subtitles.domActive
    ) {
      return;
    }
    subtitles.enabled = false;
    subtitles.epoch += 1;
    subtitles.lang = null;
    subtitles.cache.clear();
    subtitles.errorCooldownUntil = 0;
    subtitles.lastErrorText = "";
    for (const session of Array.from(subtitles.sessions.values())) {
      destroySubtitleSession(session);
    }
    subtitles.sessions.clear();
    if (subtitles.scanInterval) {
      clearInterval(subtitles.scanInterval);
      subtitles.scanInterval = 0;
    }
    stopDomSubtitleEngine();
    if (subtitles.tickerId) {
      cancelAnimationFrame(subtitles.tickerId);
      subtitles.tickerId = 0;
    }
  }

  /* ------------------------------------------------------------------ */
  /* YouTube (experimental, captions already enabled by the viewer)      */
  /* ------------------------------------------------------------------ */

  /*
   * YouTube renders captions into its own DOM instead of exposing a standard
   * TextTrack. When the viewer turns captions on, YouTube inserts
   * .ytp-caption-segment elements. We read that visible caption text, hide the
   * original caption layer while our bilingual overlay is shown, and restore it
   * as soon as captions disappear or the extension is disabled.
   *
   * This adapter never turns captions on and never performs speech recognition.
   */

  const domCaptions = {
    session: null
  };

  const YT_CAPTION_HIDE_ATTR = "data-blt-yt-captions";

  function findDomCaptionPlayer() {
    return document.querySelector(".html5-video-player");
  }

  function readDomCaptionText(player) {
    const segments = player.querySelectorAll(".ytp-caption-segment");
    if (!segments.length) return "";
    const parts = [];
    for (const segment of segments) {
      if (!segment.textContent || !segment.textContent.trim()) continue;
      // Display:none / detached segments have no client rects. Our own hide
      // rule uses visibility:hidden, so rects (and therefore reading) remain.
      if (segment.getClientRects().length === 0) continue;
      parts.push(segment.textContent.replace(/\s+/g, " ").trim());
    }
    return parts
      .join(" ")
      .replace(/\s+([,.!?;:，。！？；：])/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }

  function domCaptionErrorState() {
    return Boolean(subtitles.lastErrorText) && Date.now() < subtitles.errorCooldownUntil;
  }

  function updateDomCaptionOverlay(session) {
    if (!subtitles.enabled || !session.overlay) return;
    const key = session.currentText;
    if (!key) return;
    const translation = subtitles.cache.get(key);
    if (translation) {
      session.overlay.show({ original: key, translation });
    } else {
      session.overlay.show(
        domCaptionErrorState()
          ? { original: key, error: "翻译暂时不可用，稍后重试" }
          : { original: key, loading: true }
      );
    }
  }

  function scheduleDomCaptionTranslation(session) {
    if (!subtitles.enabled || !session) return;
    if (session.translating) {
      session.translateAgain = true;
      return;
    }
    if (!session.currentText || subtitles.cache.has(session.currentText)) return;
    if (Date.now() < subtitles.errorCooldownUntil) return;
    const source = session.currentText;
    session.translating = true;
    session.translateAgain = false;
    const requestLang = subtitles.lang;
    const requestEpoch = subtitles.epoch;
    (async () => {
      try {
        const response = await translateViaBackground([source], requestLang, "subtitles");
        if (requestEpoch !== subtitles.epoch) return;
        const translated = String(response.translations[0] || "").trim();
        if (translated) {
          subtitles.cache.set(source, translated);
          trimSubtitleCache();
        }
        subtitles.lastErrorText = "";
        subtitles.errorCooldownUntil = 0;
        if (session.currentText === source) updateDomCaptionOverlay(session);
      } catch (error) {
        if (requestEpoch !== subtitles.epoch || !subtitles.enabled) return;
        subtitles.lastErrorText = friendlyError(error);
        subtitles.errorCooldownUntil = Date.now() + 4500;
        if (Date.now() - subtitles.lastToastAt > 8000) {
          subtitles.lastToastAt = Date.now();
          showToast(`字幕翻译失败：${subtitles.lastErrorText}`, {
            type: "error",
            actionLabel: "打开设置",
            onAction: () => void openOptionsPage(),
            duration: 6000
          });
        }
        updateDomCaptionOverlay(session);
      } finally {
        session.translating = false;
        if (session.translateAgain && subtitles.enabled) {
          session.translateAgain = false;
          scheduleDomCaptionTranslation(session);
        }
      }
    })();
  }

  function setDomCaptionHidden(hidden) {
    if (hidden) {
      document.documentElement.setAttribute(YT_CAPTION_HIDE_ATTR, "1");
      subtitles.domActive = true;
      ensureSubtitleTicker();
    } else {
      document.documentElement.removeAttribute(YT_CAPTION_HIDE_ATTR);
      subtitles.domActive = false;
    }
  }

  function processDomCaptionSession(session) {
    if (!session || !subtitles.enabled || !session.player.isConnected) return;
    try {
      // If standard caption tracks are showing on this video, the TextTrack
      // engine already handles the overlay; don't double up.
      let nativeShowing = false;
      try {
        for (const track of session.video.textTracks) {
          if (
            track.mode === "showing" &&
            (track.kind === "subtitles" || track.kind === "captions")
          ) {
            nativeShowing = true;
            break;
          }
        }
      } catch {
        nativeShowing = false;
      }
      const text = nativeShowing ? "" : readDomCaptionText(session.player);
      if (!text) {
        if (session.currentText) {
          session.currentText = "";
          session.currentKey = null;
          session.overlay.hide();
        }
        setDomCaptionHidden(false);
        return;
      }
      if (text !== session.currentText) {
        session.currentText = text;
        session.currentKey = text;
      }
      setDomCaptionHidden(true);
      updateDomCaptionOverlay(session);
      scheduleDomCaptionTranslation(session);
    } catch (error) {
      // Failsafe: never leave YouTube's captions hidden if our code breaks.
      setDomCaptionHidden(false);
      if (session.overlay) session.overlay.hide();
    }
  }

  function mutationTouchesCaptions(mutation) {
    const target = mutation.target;
    const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    if (element && typeof element.closest === "function") {
      if (element.closest(".ytp-caption-window-container, .ytp-caption-segment, .caption-window")) {
        return true;
      }
    }
    for (const added of mutation.addedNodes) {
      if (added.nodeType !== Node.ELEMENT_NODE) continue;
      if (added.matches?.(".ytp-caption-window-container, .ytp-caption-segment, .caption-window")) {
        return true;
      }
      if (added.querySelector?.(".ytp-caption-window-container, .ytp-caption-segment, .caption-window")) {
        return true;
      }
    }
    return false;
  }

  function createDomCaptionSession(player) {
    const video = player.querySelector("video");
    if (!video) return null;
    const session = {
      player,
      video,
      overlay: new SubtitleOverlay(video),
      observer: null,
      debounceTimer: 0,
      currentText: "",
      currentKey: null,
      translating: false,
      translateAgain: false
    };
    session.observer = new MutationObserver((mutations) => {
      if (!mutations.some(mutationTouchesCaptions)) return;
      clearTimeout(session.debounceTimer);
      session.debounceTimer = window.setTimeout(() => {
        session.debounceTimer = 0;
        processDomCaptionSession(session);
      }, 110);
    });
    session.observer.observe(player, {
      childList: true,
      subtree: true,
      characterData: true
    });
    domCaptions.session = session;
    subtitles.domActive = false;
    processDomCaptionSession(session);
    return session;
  }

  function destroyDomCaptionSession() {
    const session = domCaptions.session;
    if (!session) {
      setDomCaptionHidden(false);
      return;
    }
    clearTimeout(session.debounceTimer);
    if (session.observer) session.observer.disconnect();
    if (session.overlay) session.overlay.destroy();
    domCaptions.session = null;
    setDomCaptionHidden(false);
  }

  function startDomSubtitleEngine() {
    syncDomSubtitleEngine();
  }

  function syncDomSubtitleEngine() {
    if (!subtitles.enabled) return;
    const player = findDomCaptionPlayer();
    if (!player) {
      if (domCaptions.session) destroyDomCaptionSession();
      return;
    }
    const video = player.querySelector("video");
    const existing = domCaptions.session;
    if (existing && existing.player === player && existing.video === video && video?.isConnected) {
      // Periodically make sure the player didn't replace its caption DOM while
      // the observer was not looking (e.g. YouTube SPA navigation).
      if (!existing.prefetching) processDomCaptionSession(existing);
      return;
    }
    if (existing) destroyDomCaptionSession();
    if (video) createDomCaptionSession(player);
  }

  function resetDomSubtitleLanguage() {
    const session = domCaptions.session;
    if (!session) return;
    session.translateAgain = false;
    updateDomCaptionOverlay(session);
    scheduleDomCaptionTranslation(session);
  }

  function stopDomSubtitleEngine() {
    destroyDomCaptionSession();
    document.documentElement.removeAttribute(YT_CAPTION_HIDE_ATTR);
    subtitles.domActive = false;
  }

  function positionDomSubtitleOverlay() {
    const session = domCaptions.session;
    if (session && session.overlay) session.overlay.position();
  }

  /* ------------------------------------------------------------------ */
  /* Settings updates + message bridge + boot                            */
  /* ------------------------------------------------------------------ */

  async function applySettingsChange(newSettings) {
    const previous = settings;
    settings = { ...DEFAULT_SETTINGS, ...(newSettings || {}) };
    settings.shortcuts = normalizeShortcutSettings(newSettings?.shortcuts);

    if (normalizeSelectionTrigger(settings.selectionTrigger) === "off") {
      hideSelectionTrigger();
      if (selectionState?.origin !== "hover") hideSelectionCard();
    }
    if (normalizeHoverTrigger(settings.hoverTranslate) === "off") {
      hideHoverCard();
    }
    if (selectionState && selectionState.targetLang !== settings.targetLang) {
      hideSelectionCard();
    }

    const displayChanged =
      previous.displayMode !== settings.displayMode ||
      previous.smartWordCount !== settings.smartWordCount ||
      previous.smartWordLength !== settings.smartWordLength ||
      previous.smartShortMode !== settings.smartShortMode;
    const pageNeedsRestart =
      page.active && (previous.targetLang !== settings.targetLang || displayChanged);
    const providerChanged =
      previous.providerMode !== settings.providerMode ||
      previous.apiKey !== settings.apiKey ||
      previous.backendUrl !== settings.backendUrl ||
      previous.backendToken !== settings.backendToken;
    const recovered = page.active && page.status === "error" && isConfigured(settings) &&
      (providerChanged || !isConfigured(previous));
    if (pageNeedsRestart || recovered) {
      void restartPageTranslation();
    }
    const autoRuleChanged =
      JSON.stringify(previous.autoTranslateSites || []) !== JSON.stringify(settings.autoTranslateSites || []) ||
      JSON.stringify(previous.neverTranslateSites || []) !== JSON.stringify(settings.neverTranslateSites || []) ||
      JSON.stringify(previous.autoTranslateLanguages || []) !==
        JSON.stringify(settings.autoTranslateLanguages || []);
    if (
      !page.active &&
      (autoRuleChanged || (!isConfigured(previous) && isConfigured(settings))) &&
      shouldAutoTranslatePage()
    ) {
      void startPageTranslation();
    }
    ensureSubtitleEngine();
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes.settings) return;
    void applySettingsChange(changes.settings.newValue || {});
  });

  const CONTENT_MESSAGE_TYPES = new Set([
    "PING",
    "GET_PAGE_STATE",
    "START_PAGE_TRANSLATION",
    "STOP_PAGE_TRANSLATION",
    "TOGGLE_PAGE_TRANSLATION",
    "RESCAN_PAGE",
    "SHOW_SELECTION_TRANSLATION"
  ]);

  function showSelectionFromContextMenu(rawText) {
    const text = String(rawText || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return { ok: false, error: "没有选中文本。" };
    const previous = lastSelectionInfo;
    let rect = null;
    if (previous && previous.rect) {
      const a = previous.text.slice(0, 24);
      const b = text.slice(0, 24);
      if (a && b && (previous.text.includes(b) || text.includes(a))) rect = previous.rect;
    }
    if (!rect) {
      const width = Math.min(220, Math.max(120, window.innerWidth - 24));
      rect = {
        left: Math.max(12, window.innerWidth / 2 - width / 2),
        top: Math.min(180, Math.max(24, window.innerHeight * 0.24)),
        right: Math.max(12, window.innerWidth / 2 + width / 2),
        bottom: Math.min(204, Math.max(48, window.innerHeight * 0.24 + 24)),
        width,
        height: 24
      };
    }
    openSelectionCard({ text, rect });
    return { ok: true };
  }

  async function handleContentMessage(message) {
    switch (message.type) {
      case "PING":
        return { ok: true, version: chrome.runtime.getManifest().version };
      case "GET_PAGE_STATE":
        return { ok: true, state: publicPageState() };
      case "START_PAGE_TRANSLATION":
        return startPageTranslation();
      case "STOP_PAGE_TRANSLATION":
        stopPageTranslation();
        return { ok: true, state: publicPageState() };
      case "TOGGLE_PAGE_TRANSLATION":
        return togglePageTranslation();
      case "RESCAN_PAGE":
        void rescanCurrentScreen();
        return { ok: true };
      case "SHOW_SELECTION_TRANSLATION":
        return showSelectionFromContextMenu(message.text);
      default:
        return { ok: false, error: "未知的消息类型。" };
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return false;
    if (!CONTENT_MESSAGE_TYPES.has(message.type)) return false;
    // Tabs.sendMessage broadcasts to every frame. Sub-frames take action but
    // stay silent, so the top frame remains the one that reports page state to
    // the popup / badge.
    if (!IS_TOP_FRAME) {
      if (message.type === "GET_PAGE_STATE") return false;
      if (message.type === "TOGGLE_PAGE_TRANSLATION") {
        void togglePageTranslation();
        return false;
      }
      if (message.type === "START_PAGE_TRANSLATION") {
        void startPageTranslation();
        return false;
      }
      if (message.type === "STOP_PAGE_TRANSLATION") {
        stopPageTranslation();
        return false;
      }
      if (message.type === "RESCAN_PAGE") {
        void rescanCurrentScreen();
        return false;
      }
    }
    Promise.resolve(handleContentMessage(message))
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: friendlyError(error) }));
    return true;
  });

  async function initializeContentScript() {
    await loadSettings();
    if (IS_TOP_FRAME) {
      await loadFabTopRatio();
      ensureUi();
      updateFabState();
      ensureSubtitleEngine();
    }
    if (shouldAutoTranslatePage()) {
      void startPageTranslation();
    }
  }

  void initializeContentScript();
})();
