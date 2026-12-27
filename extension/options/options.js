import { LANGUAGES } from "../shared/languages.js";
import { getSettings, saveSettings, DEFAULT_MODEL } from "../shared/settings.js";
import { normalizeShortcuts, shortcutsEqual } from "../shared/shortcuts.js";
import { createShortcutRecorder } from "../shared/shortcut-recorder.js";

const $ = (id) => document.getElementById(id);
let shortcutRecorder = null;
let currentShortcuts = null;

function setStatus(message, tone = "idle") {
  $("status").textContent = message;
  $("status").dataset.tone = tone;
}

function populateLanguages(selected) {
  const select = $("target-lang");
  const fragment = document.createDocumentFragment();
  for (const language of LANGUAGES) {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = language.name;
    fragment.appendChild(option);
  }
  select.replaceChildren(fragment);
  select.value = selected;
}

function fillForm(settings) {
  populateLanguages(settings.targetLang);
  $("api-key").value = settings.apiKey || "";
  $("model").value = settings.model || DEFAULT_MODEL;
  $("backend-url").value = settings.backendUrl || "";
  $("backend-token").value = settings.backendToken || "";
  $("provider-mode").value = settings.providerMode === "backend" ? "backend" : "direct";
  $("subtitle-enabled").checked = Boolean(settings.subtitleEnabled);
  $("selection-trigger").value = settings.selectionTrigger || "icon";
  $("hover-translate").value = settings.hoverTranslate || "off";
  $("display-mode").value = ["only", "bilingual", "smart"].includes(settings.displayMode)
    ? settings.displayMode
    : "bilingual";
  $("smart-word-count").value = Number(settings.smartWordCount) || 3;
  $("smart-word-length").value = Number(settings.smartWordLength) || 10;
  $("smart-short-mode").value = settings.smartShortMode === "translate" ? "translate" : "original";
  if ($("provider-mode").value === "backend") $("advanced").open = true;
  updateConnectionFields();
  updateDisplayFields();
}

function updateConnectionFields() {
  const backend = $("provider-mode").value === "backend";
  $("api-key-group").hidden = backend;
  $("model-group").hidden = backend;
  $("backend-group").hidden = !backend;
}

function updateDisplayFields() {
  const mode = $("display-mode").value;
  $("smart-settings").hidden = mode !== "smart";
  const hint = $("display-mode-hint");
  if (mode === "only") {
    hint.textContent = "隐藏原文，只显示译文。原文结构会保留，切回双语对照即可恢复。";
  } else if (mode === "smart") {
    hint.textContent = "智能处理：短文本按下方规则处理，较长的文本仍显示双语对照。";
  } else {
    hint.textContent = "译文显示在原文下方，原文保持不变。";
  }
}

function readForm() {
  const providerMode = $("provider-mode").value === "backend" ? "backend" : "direct";
  const selectionTrigger = $("selection-trigger").value;
  return {
    targetLang: $("target-lang").value,
    selectionEnabled: selectionTrigger !== "off",
    selectionTrigger,
    hoverTranslate: $("hover-translate").value,
    subtitleEnabled: $("subtitle-enabled").checked,
    displayMode: $("display-mode").value,
    smartWordCount: Number($("smart-word-count").value),
    smartWordLength: Number($("smart-word-length").value),
    smartShortMode: $("smart-short-mode").value,
    providerMode,
    apiKey: $("api-key").value.trim(),
    model: $("model").value.trim() || DEFAULT_MODEL,
    backendUrl: $("backend-url").value.trim(),
    backendToken: $("backend-token").value.trim()
  };
}

function validate(settings) {
  if (settings.providerMode === "direct" && !settings.apiKey) {
    return { message: "请先填写 DeepSeek API Key。", focus: "api-key" };
  }
  if (settings.providerMode === "backend") {
    try {
      const url = new URL(settings.backendUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { message: "后台地址必须以 http:// 或 https:// 开头。", focus: "backend-url" };
      }
    } catch {
      return { message: "请填写有效的后台地址，例如 http://127.0.0.1:8787。", focus: "backend-url" };
    }
  }
  if (!["only", "bilingual", "smart"].includes(settings.displayMode)) {
    return { message: "请选择有效的页面显示方式。", focus: "display-mode" };
  }
  if (
    !Number.isInteger(settings.smartWordCount) ||
    settings.smartWordCount < 1 ||
    settings.smartWordCount > 30
  ) {
    return { message: "连续单词数必须是 1 到 30 之间的整数。", focus: "smart-word-count" };
  }
  if (
    !Number.isInteger(settings.smartWordLength) ||
    settings.smartWordLength < 1 ||
    settings.smartWordLength > 100
  ) {
    return { message: "单词长度上限必须是 1 到 100 之间的整数。", focus: "smart-word-length" };
  }
  return null;
}

async function saveForm() {
  const next = readForm();
  const problem = validate(next);
  if (problem) {
    setStatus(problem.message, "error");
    $(problem.focus).focus();
    return null;
  }
  await saveSettings(next);
  return next;
}

async function onSave(event) {
  event.preventDefault();
  const button = $("save-button");
  button.disabled = true;
  try {
    const saved = await saveForm();
    if (saved) {
      setStatus("已保存。回到网页，点击工具栏上的「双语镜」图标就可以翻译当前页面。", "success");
    }
  } catch {
    setStatus("保存失败，请重试。", "error");
  } finally {
    button.disabled = false;
  }
}

async function onTest() {
  const button = $("test-button");
  button.disabled = true;
  $("save-button").disabled = true;
  button.textContent = "正在连接…";
  setStatus("正在保存设置并请求 DeepSeek 翻译测试句…", "busy");
  try {
    const saved = await saveForm();
    if (!saved) {
      button.textContent = "测试连接";
      return;
    }
    const response = await chrome.runtime.sendMessage({ type: "TEST_CONNECTION" });
    if (response?.ok) {
      const sample = String(response.sample || "").replace(/\s+/g, " ").trim().slice(0, 120);
      setStatus(`连接成功 · 示例译文：${sample || "（空）"}`, "success");
    } else {
      setStatus(`连接失败：${response?.error?.message || "未知错误，请检查设置后重试。"}`, "error");
    }
  } catch (error) {
    setStatus(`连接失败：${error?.message || "无法连接到扩展后台。请重新加载扩展后重试。"}`, "error");
  } finally {
    button.disabled = false;
    $("save-button").disabled = false;
    button.textContent = "测试连接";
  }
}

function toggleKeyVisibility() {
  const input = $("api-key");
  const showing = input.type === "text";
  input.type = showing ? "password" : "text";
  $("toggle-key").textContent = showing ? "显示" : "隐藏";
  $("toggle-key").setAttribute("aria-label", showing ? "显示 API Key" : "隐藏 API Key");
}

const AUTO_RULE_GROUPS = [
  ["autoTranslateSites", "自动翻译这些网站"],
  ["neverTranslateSites", "不自动翻译这些网站"],
  ["autoTranslateLanguages", "自动翻译这些语言的页面"]
];

async function onRemoveAutoRule(type, value) {
  const current = await getSettings();
  const nextList = (Array.isArray(current[type]) ? current[type] : []).filter((item) => item !== value);
  const next = await saveSettings({ [type]: nextList });
  renderAutoRules(next);
}

function renderAutoRules(settings) {
  const root = $("auto-rules");
  root.replaceChildren();
  let any = false;
  for (const [type, label] of AUTO_RULE_GROUPS) {
    const values = Array.isArray(settings[type]) ? settings[type] : [];
    if (values.length === 0) continue;
    any = true;
    const group = document.createElement("div");
    group.className = "rule-group";
    const title = document.createElement("div");
    title.className = "rule-group-title";
    title.textContent = label;
    group.appendChild(title);
    for (const value of values) {
      const row = document.createElement("div");
      row.className = "rule-row";
      const text = document.createElement("span");
      text.className = "rule-value";
      text.textContent = value;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "rule-remove";
      remove.textContent = "移除";
      remove.addEventListener("click", () => void onRemoveAutoRule(type, value));
      row.append(text, remove);
      group.appendChild(row);
    }
    root.appendChild(group);
  }
  if (!any) {
    const empty = document.createElement("p");
    empty.className = "rules-empty";
    empty.textContent = "暂无自动翻译规则。";
    root.appendChild(empty);
  }
}

async function onShortcutCommit(action, shortcut) {
  const shortcuts = normalizeShortcuts({ ...currentShortcuts, [action]: shortcut });
  const other = action === "toggle" ? "rescan" : "toggle";
  if (shortcut && shortcuts[other] && shortcutsEqual(shortcut, shortcuts[other])) {
    setStatus("这个快捷键已被另一个动作使用，请换一个。", "error");
    shortcutRecorder?.refresh();
    return;
  }
  try {
    const saved = await saveSettings({ shortcuts });
    currentShortcuts = saved.shortcuts;
    shortcutRecorder?.refresh();
    setStatus("快捷键已保存。", "success");
  } catch {
    setStatus("快捷键保存失败，请重试。", "error");
    shortcutRecorder?.refresh();
  }
}

function setupShortcutRecorder() {
  shortcutRecorder = createShortcutRecorder({
    buttons: { toggle: $("shortcut-toggle"), rescan: $("shortcut-rescan") },
    getShortcuts: () => currentShortcuts,
    onCommit: (action, shortcut) => void onShortcutCommit(action, shortcut)
  });
}

function bind() {
  $("settings-form").addEventListener("submit", (event) => void onSave(event));
  $("test-button").addEventListener("click", () => void onTest());
  $("toggle-key").addEventListener("click", toggleKeyVisibility);
  $("provider-mode").addEventListener("change", () => {
    updateConnectionFields();
    setStatus("", "idle");
  });
  $("display-mode").addEventListener("change", () => {
    updateDisplayFields();
    setStatus("", "idle");
  });
  for (const id of [
    "api-key",
    "target-lang",
    "model",
    "backend-url",
    "backend-token",
    "selection-trigger",
    "hover-translate",
    "subtitle-enabled",
    "display-mode",
    "smart-word-count",
    "smart-word-length",
    "smart-short-mode"
  ]) {
    $(id).addEventListener("input", () => {
      if ($("status").dataset.tone !== "idle") setStatus("", "idle");
    });
    $(id).addEventListener("change", () => {
      if ($("status").dataset.tone !== "idle") setStatus("", "idle");
    });
  }
}

async function boot() {
  const initial = await getSettings();
  fillForm(initial);
  currentShortcuts = initial.shortcuts;
  renderAutoRules(initial);
  bind();
  setupShortcutRecorder();
  // On a first-time visit the API key is the obvious next step.
  if (initial.providerMode !== "backend" && !initial.apiKey) {
    $("api-key").focus();
  }
}

void boot().catch(() => {
  setStatus("设置加载失败，请刷新页面重试。", "error");
});
