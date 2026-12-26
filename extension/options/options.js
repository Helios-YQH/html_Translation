import { LANGUAGES } from "../shared/languages.js";
import { getSettings, saveSettings, DEFAULT_MODEL } from "../shared/settings.js";

const $ = (id) => document.getElementById(id);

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
  $("selection-enabled").checked = Boolean(settings.selectionEnabled);
  $("subtitle-enabled").checked = Boolean(settings.subtitleEnabled);
  if ($("provider-mode").value === "backend") $("advanced").open = true;
  updateConnectionFields();
}

function updateConnectionFields() {
  const backend = $("provider-mode").value === "backend";
  $("api-key-group").hidden = backend;
  $("model-group").hidden = backend;
  $("backend-group").hidden = !backend;
}

function readForm() {
  const providerMode = $("provider-mode").value === "backend" ? "backend" : "direct";
  return {
    targetLang: $("target-lang").value,
    selectionEnabled: $("selection-enabled").checked,
    subtitleEnabled: $("subtitle-enabled").checked,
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

function bind() {
  $("settings-form").addEventListener("submit", (event) => void onSave(event));
  $("test-button").addEventListener("click", () => void onTest());
  $("toggle-key").addEventListener("click", toggleKeyVisibility);
  $("provider-mode").addEventListener("change", () => {
    updateConnectionFields();
    setStatus("", "idle");
  });
  for (const id of ["api-key", "target-lang", "model", "backend-url", "backend-token", "selection-enabled", "subtitle-enabled"]) {
    $(id).addEventListener("input", () => {
      if ($("status").dataset.tone !== "idle") setStatus("", "idle");
    });
    $(id).addEventListener("change", () => {
      if ($("status").dataset.tone !== "idle") setStatus("", "idle");
    });
  }
}

async function boot() {
  fillForm(await getSettings());
  bind();
  // On a first-time visit the API key is the obvious next step.
  const settings = await getSettings();
  if (settings.providerMode !== "backend" && !settings.apiKey) {
    $("api-key").focus();
  }
}

void boot().catch(() => {
  setStatus("设置加载失败，请刷新页面重试。", "error");
});
