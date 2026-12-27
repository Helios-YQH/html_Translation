import { LANGUAGES } from "../shared/languages.js";
import {
  getSettings,
  saveSettings,
  isConfigured,
  DEFAULT_SETTINGS
} from "../shared/settings.js";
import { normalizeShortcuts, shortcutsEqual } from "../shared/shortcuts.js";
import { createShortcutRecorder } from "../shared/shortcut-recorder.js";

const $ = (id) => document.getElementById(id);

const LANGUAGE_LABELS = {
  en: "英语 (English)",
  ja: "日语 (日本語)",
  ko: "韩语 (한국어)",
  fr: "法语 (Français)",
  de: "德语 (Deutsch)",
  es: "西班牙语 (Español)",
  ru: "俄语 (Русский)",
  pt: "葡萄牙语 (Português)"
};

const DISPLAY_MODES = ["only", "bilingual", "smart"];

let settings = { ...DEFAULT_SETTINGS };
let pageInfo = { supported: false, state: null, url: "" };
let flash = null;
let flashTimer = 0;
let pollTimer = 0;
let actionBusy = false;
let shortcutRecorder = null;

function normalizeDisplayMode(value) {
  return DISPLAY_MODES.includes(value) ? value : "bilingual";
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

function modeHintText() {
  const mode = normalizeDisplayMode(settings.displayMode);
  if (mode === "only") return "仅显示译文，原文内容会暂时隐藏。";
  if (mode === "smart") {
    const count = normalizeSmartWordCount(settings.smartWordCount);
    const length = normalizeSmartWordLength(settings.smartWordLength);
    return settings.smartShortMode === "translate"
      ? `连续不超过 ${count} 个单词且每个单词长度小于 ${length} 时只显示译文，其余双语对照。`
      : `连续不超过 ${count} 个单词且每个单词长度小于 ${length} 时保持原文，其余双语对照。`;
  }
  return "译文显示在原文下方，原文保持不变。";
}

function siteMatchesRule(hostname, rule) {
  const host = String(hostname || "").toLowerCase();
  const clean = String(rule || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^\*\./, "")
    .replace(/\/.*$/, "");
  if (!host || !clean) return false;
  return host === clean || host.endsWith(`.${clean}`);
}

function ruleCoversHost(host, rule) {
  return siteMatchesRule(host, rule) || siteMatchesRule(rule, host);
}

function currentAutoHost() {
  return String(pageInfo.state?.pageHost || "").toLowerCase().replace(/^www\./, "");
}

function currentAutoLanguage() {
  return String(pageInfo.state?.pageLang || "").trim().toLowerCase().split(/[-_]/)[0];
}

function autoModeFor(candidate, host, langBase) {
  const never = Array.isArray(candidate.neverTranslateSites) ? candidate.neverTranslateSites : [];
  if (host && never.some((rule) => siteMatchesRule(host, rule))) return "site-off";
  const sites = Array.isArray(candidate.autoTranslateSites) ? candidate.autoTranslateSites : [];
  if (host && sites.some((rule) => siteMatchesRule(host, rule))) return "site-on";
  const languages = Array.isArray(candidate.autoTranslateLanguages) ? candidate.autoTranslateLanguages : [];
  if (langBase && languages.some((code) => String(code || "").toLowerCase().split(/[-_]/)[0] === langBase)) {
    return "lang-on";
  }
  return "off";
}

function renderAutoTranslate() {
  const select = $("auto-translate");
  const host = currentAutoHost();
  const langBase = currentAutoLanguage();
  const languageOption = select.querySelector('option[value="lang-on"]');
  if (langBase) {
    languageOption.disabled = false;
    languageOption.textContent = `自动翻译 ${LANGUAGE_LABELS[langBase] || langBase}`;
  } else {
    languageOption.disabled = true;
    languageOption.textContent = "自动翻译此语言";
  }
  if (!pageInfo.supported || !host) {
    select.disabled = true;
    select.value = "off";
    return;
  }
  select.disabled = false;
  select.value = autoModeFor(settings, host, langBase);
}

function syncControls() {
  $("target-lang").value = settings.targetLang;
  $("selection-trigger").value = ["off", "direct", "icon", "ctrl", "alt", "shift"].includes(settings.selectionTrigger)
    ? settings.selectionTrigger
    : "icon";
  $("hover-translate").value = ["off", "direct", "ctrl", "alt", "shift"].includes(settings.hoverTranslate)
    ? settings.hoverTranslate
    : "off";
  for (const tab of document.querySelectorAll(".mode-tab")) {
    const selected = tab.dataset.mode === normalizeDisplayMode(settings.displayMode);
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
  }
  $("mode-hint").textContent = modeHintText();
  renderAutoTranslate();
}

function statusForPage() {
  const state = pageInfo.state;
  if (!isConfigured(settings)) {
    return { text: "尚未配置 DeepSeek API Key", tone: "error" };
  }
  if (!pageInfo.supported) {
    return { text: "浏览器内置页或受保护页面无法翻译。", tone: "muted" };
  }
  if (!state) return { text: "", tone: "" };
  if (state.status === "translating") {
    return { text: `正在翻译… ${state.done}/${state.total}`, tone: "" };
  }
  if (state.status === "error") {
    return { text: `翻译失败：${state.error || "未知错误"}`, tone: "error" };
  }
  if (state.active) {
    return { text: `已翻译 ${state.done} 段，可随时恢复原文。`, tone: "" };
  }
  return { text: "", tone: "" };
}

function renderAction() {
  const button = $("translate-button");
  const state = pageInfo.state;
  button.disabled = false;
  button.removeAttribute("data-busy");

  if (!isConfigured(settings)) {
    button.textContent = "去设置 API Key";
    return;
  }
  if (!pageInfo.supported) {
    button.textContent = "当前页面不可翻译";
    button.disabled = true;
    return;
  }
  if (actionBusy) {
    button.disabled = true;
    button.dataset.busy = "true";
  }
  if (state?.status === "translating") {
    button.textContent = "停止翻译";
  } else if (state?.status === "error") {
    button.textContent = "重试翻译";
  } else if (state?.active) {
    button.textContent = "恢复原文";
  } else {
    button.textContent = "翻译当前页面";
  }
}

function renderStatus() {
  const status = $("status-line");
  const next = flash ? { text: flash.text, tone: flash.tone || "" } : statusForPage();
  status.textContent = next.text;
  if (next.tone) status.dataset.tone = next.tone;
  else delete status.dataset.tone;
}

function render() {
  syncControls();
  renderAction();
  renderStatus();
  shortcutRecorder?.refresh();
}

function showFlash(text, tone = "", duration = 1800) {
  flash = { text, tone };
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flash = null;
    render();
  }, duration);
  render();
}

function schedulePoll(delay = 500) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void refreshPageState(), delay);
}

async function refreshPageState() {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB_STATE" });
  } catch {
    return;
  }
  if (!response || !response.ok) return;
  pageInfo = {
    supported: Boolean(response.supported),
    state: response.state || null,
    url: response.url || ""
  };
  render();
  if (pageInfo.state?.status === "translating") schedulePoll();
}

async function patchSettings(patch, message = "") {
  try {
    settings = await saveSettings(patch);
    render();
    if (message) showFlash(message);
    schedulePoll();
  } catch {
    showFlash("保存失败，请重试。", "error", 3000);
  }
}

function populateLanguages() {
  const select = $("target-lang");
  const fragment = document.createDocumentFragment();
  for (const language of LANGUAGES) {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = language.name;
    fragment.appendChild(option);
  }
  select.replaceChildren(fragment);
}

function buildAutoTranslatePatch(choice) {
  const host = currentAutoHost();
  const langBase = currentAutoLanguage();
  let sites = Array.isArray(settings.autoTranslateSites) ? [...settings.autoTranslateSites] : [];
  let never = Array.isArray(settings.neverTranslateSites) ? [...settings.neverTranslateSites] : [];
  let languages = Array.isArray(settings.autoTranslateLanguages)
    ? [...settings.autoTranslateLanguages]
    : [];
  sites = sites.filter((rule) => !ruleCoversHost(host, rule));
  never = never.filter((rule) => !ruleCoversHost(host, rule));
  languages = languages.filter((code) => String(code || "").toLowerCase().split(/[-_]/)[0] !== langBase);

  if (choice === "site-on" && host) {
    sites.push(host);
  } else if (choice === "site-off" && host) {
    never.push(host);
  } else if (choice === "lang-on" && langBase) {
    languages.push(langBase);
  }
  return {
    autoTranslateSites: sites,
    neverTranslateSites: never,
    autoTranslateLanguages: languages
  };
}

function wireEvents() {
  $("target-lang").addEventListener("change", (event) => {
    void patchSettings({ targetLang: event.target.value });
  });

  for (const tab of document.querySelectorAll(".mode-tab")) {
    tab.addEventListener("click", () => {
      const next = tab.dataset.mode;
      if (next === normalizeDisplayMode(settings.displayMode)) return;
      void patchSettings({ displayMode: next }, "已切换显示方式");
    });
  }

  $("selection-trigger").addEventListener("change", (event) => {
    void patchSettings({ selectionTrigger: event.target.value }, "已保存划词设置");
  });
  $("hover-translate").addEventListener("change", (event) => {
    void patchSettings({ hoverTranslate: event.target.value }, "已保存悬停设置");
  });
  $("auto-translate").addEventListener("change", (event) => {
    const choice = event.target.value;
    if (choice !== "off" && choice !== "site-on" && choice !== "site-off" && choice !== "lang-on") return;
    void patchSettings(buildAutoTranslatePatch(choice), "已保存自动翻译规则");
  });

  $("translate-button").addEventListener("click", () => void onTranslateClick());
  $("open-options").addEventListener("click", () => {
    void chrome.runtime.openOptionsPage();
    window.close();
  });
}

async function onTranslateClick() {
  if (actionBusy) return;
  if (!isConfigured(settings)) {
    void chrome.runtime.openOptionsPage();
    window.close();
    return;
  }
  actionBusy = true;
  render();
  try {
    const response = await chrome.runtime.sendMessage({ type: "TOGGLE_ACTIVE_TAB" });
    if (!response) {
      showFlash("扩展后台没有响应，请稍后重试。", "error", 3000);
    } else if (!response.ok) {
      showFlash(response.error?.message || "操作失败，请重试。", "error", 3000);
    } else {
      pageInfo = {
        supported: Boolean(response.supported),
        state: response.state || null,
        url: response.url || pageInfo.url
      };
      flash = null;
    }
  } catch {
    showFlash("操作失败，请刷新页面后重试。", "error", 3000);
  } finally {
    actionBusy = false;
    render();
    schedulePoll(300);
  }
}

async function onShortcutCommit(action, shortcut) {
  const shortcuts = normalizeShortcuts({ ...settings.shortcuts, [action]: shortcut });
  const other = action === "toggle" ? "rescan" : "toggle";
  if (shortcut && shortcuts[other] && shortcutsEqual(shortcut, shortcuts[other])) {
    showFlash("这个快捷键已被另一个动作使用，请换一个。", "error", 2600);
    shortcutRecorder?.refresh();
    return;
  }
  await patchSettings({ shortcuts }, "快捷键已保存");
  shortcutRecorder?.refresh();
}

function setupShortcutRecorder() {
  shortcutRecorder = createShortcutRecorder({
    buttons: { toggle: $("shortcut-toggle"), rescan: $("shortcut-rescan") },
    getShortcuts: () => settings.shortcuts,
    onCommit: (action, shortcut) => void onShortcutCommit(action, shortcut)
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.settings?.newValue) return;
  settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
  settings.shortcuts = normalizeShortcuts(changes.settings.newValue.shortcuts);
  render();
});

async function boot() {
  populateLanguages();
  settings = await getSettings();
  $("version").textContent = `v${chrome.runtime.getManifest().version}`;
  wireEvents();
  setupShortcutRecorder();
  syncControls();
  render();
  await refreshPageState();
}

void boot().catch(() => {
  showFlash("加载设置失败，请关闭弹窗后重试。", "error", 4000);
});
