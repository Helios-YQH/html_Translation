import {
  CACHE_VERSION,
  DEFAULT_MODEL,
  PROMPT_VERSION,
  getSettings,
  settingsIssue
} from "../shared/settings.js";
import { isSupportedLanguage } from "../shared/languages.js";
import {
  TranslateError,
  callProvider
} from "./deepseek.js";
import {
  getManyFromCache,
  putManyInCache
} from "./cache.js";
import { recordUsage } from "./usage.js";

export const MAX_INPUT_ITEMS = 80;
export const MAX_REQUEST_ITEMS = 12;
export const MAX_REQUEST_CHARS = 3000;
export const MAX_SINGLE_TEXT_CHARS = 3000;

/** Split indexes of strings into batches bounded by count and character sum. */
export function chunkIndices(lengths, limits = {}) {
  const maxItems = limits.maxItems ?? MAX_REQUEST_ITEMS;
  const maxChars = limits.maxChars ?? MAX_REQUEST_CHARS;
  const chunks = [];
  let current = [];
  let chars = 0;
  for (let index = 0; index < lengths.length; index += 1) {
    const length = Number(lengths[index]) || 0;
    if (current.length > 0 && (current.length >= maxItems || chars + length > maxChars)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(index);
    chars += length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function cacheKeyMaterial({ targetLang, settings, text }) {
  const scope =
    settings.providerMode === "backend"
      ? `backend:${String(settings.backendUrl || "").replace(/\/+$/, "")}`
      : settings.model || DEFAULT_MODEL;
  return `${CACHE_VERSION}\n${PROMPT_VERSION}\n${targetLang}\n${scope}\n${text}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addUsage(stats, usage) {
  stats.inputTokens += Number(usage?.inputTokens) || 0;
  stats.outputTokens += Number(usage?.outputTokens) || 0;
  stats.totalTokens += Number(usage?.totalTokens) || 0;
}

async function callWithRetry(settings, texts, targetLang, fetchImpl) {
  const retryDelays = [450, 1200];
  let lastError;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      return await callProvider(settings, texts, targetLang, { fetchImpl });
    } catch (error) {
      lastError = error;
      const retryable = error instanceof TranslateError && error.retryable;
      if (!retryable || attempt === retryDelays.length) throw error;
      await sleep(retryDelays[attempt]);
    }
  }
  throw lastError;
}

/**
 * Translate one chunk. If the model returns malformed JSON for a multi-item
 * chunk, split the work and retry smaller pieces rather than losing the batch.
 */
async function translateChunk(settings, texts, targetLang, stats, fetchImpl) {
  try {
    const result = await callWithRetry(settings, texts, targetLang, fetchImpl);
    stats.requests += 1;
    addUsage(stats, result.usage);
    return result.translations;
  } catch (error) {
    const splittable =
      error instanceof TranslateError &&
      (error.code === "MODEL_FORMAT" || error.code === "RESPONSE_TRUNCATED");
    if (splittable && texts.length > 1) {
      const middle = Math.ceil(texts.length / 2);
      const first = await translateChunk(settings, texts.slice(0, middle), targetLang, stats, fetchImpl);
      const second = await translateChunk(settings, texts.slice(middle), targetLang, stats, fetchImpl);
      return [...first, ...second];
    }
    throw error;
  }
}

/**
 * Translate an array of strings with cache, de-duplication, chunking,
 * retries and split-on-bad-format fallback.
 *
 * @returns {Promise<{translations: string[], meta: {cacheHits:number,requests:number,totalTokens:number}}>}
 */
export async function translateTexts(rawTexts, targetLang, options = {}) {
  if (!Array.isArray(rawTexts) || rawTexts.length === 0) {
    throw new TranslateError("INVALID_INPUT", "没有可翻译的文本。");
  }
  if (rawTexts.length > MAX_INPUT_ITEMS) {
    throw new TranslateError("TOO_MANY_TEXTS", `一次最多翻译 ${MAX_INPUT_ITEMS} 段文本。`);
  }
  if (!isSupportedLanguage(targetLang)) {
    throw new TranslateError("INVALID_LANGUAGE", "不支持这个目标语言。");
  }

  const texts = rawTexts.map((item) => (typeof item === "string" ? item : ""));
  const prepared = texts.map((item) => item.trim());
  if (prepared.some((item) => item.length > MAX_SINGLE_TEXT_CHARS)) {
    throw new TranslateError(
      "TEXT_TOO_LONG",
      `单段文本不能超过 ${MAX_SINGLE_TEXT_CHARS} 个字符，请分段后再试。`
    );
  }

  const settings = await getSettings();
  const issue = settingsIssue(settings);
  if (issue) {
    const code = settings.providerMode === "backend" ? "MISSING_BACKEND_URL" : "MISSING_API_KEY";
    throw new TranslateError(code, issue);
  }

  const resultByText = new Map();
  const uniqueTexts = [];
  for (const text of prepared) {
    if (text && !resultByText.has(text)) {
      resultByText.set(text, undefined);
      uniqueTexts.push(text);
    }
  }

  if (uniqueTexts.length === 0) {
    return { translations: texts.map(() => ""), meta: { cacheHits: 0, requests: 0, totalTokens: 0 } };
  }

  const keys = await Promise.all(
    uniqueTexts.map((text) => sha256Hex(cacheKeyMaterial({ targetLang, settings, text })))
  );

  let cached = [];
  try {
    cached = await getManyFromCache(keys);
  } catch {
    // A unavailable cache must never block translation.
    cached = [];
  }

  const misses = [];
  let cacheHits = 0;
  uniqueTexts.forEach((text, index) => {
    if (typeof cached[index] === "string" && cached[index].trim()) {
      resultByText.set(text, cached[index]);
      cacheHits += 1;
    } else {
      misses.push({ text, key: keys[index] });
    }
  });

  const stats = { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const chunks = chunkIndices(misses.map((item) => item.text.length));
  const fetchImpl = options.fetchImpl || fetch;

  for (const indexes of chunks) {
    const chunk = indexes.map((index) => misses[index]);
    const translations = await translateChunk(
      settings,
      chunk.map((item) => item.text),
      targetLang,
      stats,
      fetchImpl
    );
    if (translations.length !== chunk.length) {
      throw new TranslateError("MODEL_FORMAT", "模型返回的译文数量不一致，请重试。");
    }
    if (translations.some((translation) => !translation.trim())) {
      throw new TranslateError("MODEL_FORMAT", "翻译服务返回了空译文，请重试。");
    }
    const now = Date.now();
    const entries = [];
    translations.forEach((translation, index) => {
      resultByText.set(chunk[index].text, translation);
      entries.push({ key: chunk[index].key, value: translation, createdAt: now });
    });
    try {
      await putManyInCache(entries);
    } catch {
      // Cache write failure is non-fatal.
    }
  }

  const inputCharacters = prepared.reduce((sum, item) => sum + item.length, 0);
  try {
    await recordUsage({
      requests: stats.requests,
      cacheHits,
      characters: inputCharacters,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      totalTokens: stats.totalTokens
    });
  } catch {
    // Usage stats are best-effort and never affect translation results.
  }

  return {
    translations: texts.map((item) => {
      const clean = item.trim();
      return clean ? resultByText.get(clean) ?? "" : "";
    }),
    meta: {
      cacheHits,
      requests: stats.requests,
      totalTokens: stats.totalTokens
    }
  };
}
