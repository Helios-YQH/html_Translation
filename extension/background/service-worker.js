import { callProvider, serializeError } from "./deepseek.js";
import { translateTexts } from "./engine.js";
import { clearCache, getCacheCount } from "./cache.js";
import { getUsage, resetUsage } from "./usage.js";
import { getSettings, isConfigured, settingsIssue } from "../shared/settings.js";

const MENU_SELECTION = "blt-translate-selection";
const MENU_PAGE = "blt-toggle-page";
const MENU_SETTINGS = "blt-open-settings";

/* ------------------------------------------------------------------ */
/* Context menus                                                       */
/* ------------------------------------------------------------------ */

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: MENU_SELECTION,
        title: "用双语镜翻译：“%s”",
        contexts: ["selection"]
      },
      () => void chrome.runtime.lastError
    );
    chrome.contextMenus.create(
      {
        id: MENU_PAGE,
        title: "双语镜：翻译 / 恢复当前页面",
        contexts: ["page"]
      },
      () => void chrome.runtime.lastError
    );
    chrome.contextMenus.create(
      {
        id: MENU_SETTINGS,
        title: "双语镜：设置…",
        contexts: ["action"]
      },
      () => void chrome.runtime.lastError
    );
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
});

/* ------------------------------------------------------------------ */
/* Tab helpers                                                         */
/* ------------------------------------------------------------------ */

async function injectContentScript(tabId, frameId) {
  const target = typeof frameId === "number" ? { tabId, frameIds: [frameId] } : { tabId };
  try {
    await chrome.scripting.insertCSS({
      target,
      files: ["content/content.css"]
    });
  } catch {
    // CSS may already be present; executeScript below decides success.
  }
  await chrome.scripting.executeScript({
    target,
    files: ["content/content.js"]
  });
}

/**
 * Send a message to a tab, injecting the content script if the tab was open
 * before the extension was installed/reloaded.
 */
async function sendToTab(tabId, message, options = {}) {
  const sendOptions = typeof options.frameId === "number" ? { frameId: options.frameId } : undefined;
  try {
    return await chrome.tabs.sendMessage(tabId, message, sendOptions);
  } catch {
    await injectContentScript(tabId, options.frameId);
    return chrome.tabs.sendMessage(tabId, message, sendOptions);
  }
}

async function resolveActiveTab(sender) {
  // A content script reports its own tab (works for iframes too), while an
  // extension page opened inside a tab still has to use the real active tab.
  if (sender?.tab?.id && !String(sender.url || "").startsWith("chrome-extension://")) {
    return sender.tab;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

const BADGE_COLOR = {
  active: "#2563EB",
  done: "#0F766E",
  error: "#DC2626"
};

async function setBadge(tabId, text, color) {
  if (!tabId) return;
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color });
      await chrome.action.setBadgeTextColor?.({ tabId, color: "#FFFFFF" });
    }
  } catch {
    // Badge is a cosmetic enhancement; never let it break translation.
  }
}

async function clearBadge(tabId) {
  await setBadge(tabId, "", BADGE_COLOR.active);
}

async function updateBadgeForState(tabId, state) {
  if (!tabId) return;
  if (!state || !state.active) {
    await clearBadge(tabId);
    return;
  }
  if (state.status === "translating") {
    await setBadge(tabId, "译", BADGE_COLOR.active);
  } else if (state.status === "error") {
    await setBadge(tabId, "!", BADGE_COLOR.error);
  } else if (state.status === "done") {
    await setBadge(tabId, "✓", BADGE_COLOR.done);
  } else {
    await clearBadge(tabId);
  }
}

/* ------------------------------------------------------------------ */
/* Commands and context menu clicks                                    */
/* ------------------------------------------------------------------ */

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SETTINGS) {
    void chrome.runtime.openOptionsPage();
    return;
  }
  if (!tab?.id) return;
  if (info.menuItemId === MENU_SELECTION) {
    const text = String(info.selectionText || "").trim();
    if (!text) return;
    sendToTab(tab.id, { type: "SHOW_SELECTION_TRANSLATION", text }, { frameId: info.frameId }).catch(() => {
      void setBadge(tab.id, "!", BADGE_COLOR.error);
    });
  } else if (info.menuItemId === MENU_PAGE) {
    sendToTab(tab.id, { type: "TOGGLE_PAGE_TRANSLATION" }).catch(() => {
      void setBadge(tab.id, "!", BADGE_COLOR.error);
    });
  }
});

/* ------------------------------------------------------------------ */
/* Badge lifecycle                                                     */
/* ------------------------------------------------------------------ */

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    void clearBadge(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void clearBadge(tabId);
});

/* ------------------------------------------------------------------ */
/* Message handlers                                                    */
/* ------------------------------------------------------------------ */

async function testConnection() {
  const settings = await getSettings();
  const issue = settingsIssue(settings);
  if (issue) {
    const code = settings.providerMode === "backend" ? "MISSING_BACKEND_URL" : "MISSING_API_KEY";
    return { ok: false, error: { code, message: issue } };
  }
  const sample = "The quick brown fox jumps over the lazy dog.";
  try {
    const result = await callProvider(settings, [sample], settings.targetLang);
    return {
      ok: true,
      sample: result.translations[0],
      usage: result.usage
    };
  } catch (error) {
    return { ok: false, error: serializeError(error) };
  }
}

const handlers = {
  async TRANSLATE(message) {
    const result = await translateTexts(message.texts, message.targetLang, {
      trigger: message.trigger || "unknown"
    });
    return { ok: true, translations: result.translations, meta: result.meta };
  },
  async TEST_CONNECTION() {
    return testConnection();
  },
  async GET_USAGE() {
    const [usage, cacheEntries] = await Promise.all([
      getUsage(),
      getCacheCount().catch(() => 0)
    ]);
    return { ok: true, usage, cacheEntries };
  },
  async RESET_USAGE() {
    const usage = await resetUsage();
    return { ok: true, usage };
  },
  async CLEAR_CACHE() {
    await clearCache();
    return { ok: true };
  },
  async OPEN_OPTIONS() {
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  },
  async PAGE_PROGRESS(message, sender) {
    await updateBadgeForState(sender.tab?.id, message.state);
    return { ok: true };
  },
  async GET_ACTIVE_TAB_STATE(message, sender) {
    const tab = await resolveActiveTab(sender);
    if (!tab?.id) return { ok: false, error: { message: "没有找到当前标签页。" } };
    try {
      const response = await sendToTab(tab.id, { type: "GET_PAGE_STATE" });
      return {
        ok: true,
        tabId: tab.id,
        supported: true,
        url: tab.url || "",
        state: response?.state || null
      };
    } catch {
      return { ok: true, tabId: tab.id, supported: false, url: tab.url || "", state: null };
    }
  },
  async TOGGLE_ACTIVE_TAB(message, sender) {
    const tab = await resolveActiveTab(sender);
    if (!tab?.id) return { ok: false, error: { message: "没有找到当前标签页。" } };
    try {
      const response = await sendToTab(tab.id, { type: "TOGGLE_PAGE_TRANSLATION" });
      return {
        ok: response?.ok !== false,
        tabId: tab.id,
        supported: true,
        url: tab.url || "",
        state: response?.state || null,
        error: response?.error || null
      };
    } catch {
      return { ok: true, tabId: tab.id, supported: false, url: tab.url || "", state: null };
    }
  },
  async RESCAN_ACTIVE_TAB(message, sender) {
    const tab = await resolveActiveTab(sender);
    if (!tab?.id) return { ok: false, error: { message: "没有找到当前标签页。" } };
    try {
      const response = await sendToTab(tab.id, { type: "RESCAN_PAGE" });
      return { ok: response?.ok !== false, supported: true, state: response?.state || null };
    } catch {
      return { ok: true, supported: false, state: null };
    }
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  if (message.type === "PING") {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return false;
  }

  const handler = handlers[message.type];
  if (!handler) return false;

  Promise.resolve(handler(message, sender))
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: serializeError(error) }));
  return true;
});

export { isConfigured, settingsIssue };
