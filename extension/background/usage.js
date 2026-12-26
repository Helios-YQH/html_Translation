/**
 * Local-only, privacy-friendly usage counters. No server-side account needed.
 */

const USAGE_KEY = "usageStats";

export const EMPTY_USAGE = Object.freeze({
  since: null,
  requests: 0,
  cacheHits: 0,
  characters: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0
});

export async function getUsage() {
  const stored = await chrome.storage.local.get(USAGE_KEY);
  return { ...EMPTY_USAGE, ...(stored[USAGE_KEY] || {}) };
}

export async function recordUsage(delta) {
  const current = await getUsage();
  const next = {
    ...current,
    since: current.since || new Date().toISOString(),
    requests: current.requests + (Number(delta.requests) || 0),
    cacheHits: current.cacheHits + (Number(delta.cacheHits) || 0),
    characters: current.characters + (Number(delta.characters) || 0),
    inputTokens: current.inputTokens + (Number(delta.inputTokens) || 0),
    outputTokens: current.outputTokens + (Number(delta.outputTokens) || 0),
    totalTokens: current.totalTokens + (Number(delta.totalTokens) || 0)
  };
  await chrome.storage.local.set({ [USAGE_KEY]: next });
  return next;
}

export async function resetUsage() {
  const next = { ...EMPTY_USAGE, since: new Date().toISOString() };
  await chrome.storage.local.set({ [USAGE_KEY]: next });
  return next;
}
