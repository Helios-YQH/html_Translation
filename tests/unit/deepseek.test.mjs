import test from "node:test";
import assert from "node:assert/strict";
import {
  TranslateError,
  buildDeepSeekRequestBody,
  buildSystemPrompt,
  callDeepSeek,
  errorFromHttp,
  fetchTextWithTimeout,
  parseDeepSeekResponse,
  parseModelContent,
  serializeError,
  stripJsonFence
} from "../../extension/background/deepseek.js";
import {
  cacheKeyMaterial,
  chunkIndices,
  sha256Hex,
  translateTexts
} from "../../extension/background/engine.js";

test("translation rejects a whitespace-only response and can retry the same text", async (t) => {
  globalThis.chrome = {
    storage: { local: { get: async () => ({ settings: { apiKey: "unit-test" } }) } }
  };
  t.after(() => { delete globalThis.chrome; });

  let translation = " ";
  const fetchImpl = async () => Response.json({
    choices: [{
      finish_reason: "stop",
      message: { content: JSON.stringify({ translations: [translation] }) }
    }]
  });
  await assert.rejects(translateTexts(["Hello"], "zh-CN", { fetchImpl }), { code: "MODEL_FORMAT" });
  translation = "你好";
  const result = await translateTexts(["Hello"], "zh-CN", { fetchImpl });
  assert.deepEqual(result.translations, ["你好"]);
});

test("buildSystemPrompt names the target language and forbids extra labels/newlines", () => {
  const prompt = buildSystemPrompt("zh-CN");
  assert.match(prompt, /简体中文 \(zh-CN\)/);
  assert.match(prompt, /translations/);
  assert.match(prompt, /不要在译文内部添加换行/);
  assert.match(prompt, /不要添加“译文：”/);
  assert.match(prompt, /\[\[MATH_1\]\]/);
});

test("buildDeepSeekRequestBody uses JSON mode and sends texts as JSON", () => {
  const body = buildDeepSeekRequestBody({
    model: "deepseek-chat",
    texts: ["Hello", "How are you?"],
    targetLang: "zh-CN"
  });
  assert.equal(body.model, "deepseek-chat");
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, "system");
  assert.deepEqual(JSON.parse(body.messages[1].content), ["Hello", "How are you?"]);
});

test("stripJsonFence removes ```json fences", () => {
  assert.equal(stripJsonFence('```json\n{"translations":["你好"]}\n```'), '{"translations":["你好"]}');
  assert.equal(stripJsonFence('{"translations":["你好"]}'), '{"translations":["你好"]}');
});

test("parseModelContent accepts object, array and numeric-object shapes", () => {
  assert.deepEqual(parseModelContent('{"translations":["一","二"]}', 2), ["一", "二"]);
  assert.deepEqual(parseModelContent('["一","二"]', 2), ["一", "二"]);
  assert.deepEqual(parseModelContent('{"0":"一","1":"二"}', 2), ["一", "二"]);
});

test("parseModelContent rejects malformed JSON, wrong count and non-string items", () => {
  assert.throws(() => parseModelContent("not json", 1), (error) => error.code === "MODEL_FORMAT");
  assert.throws(() => parseModelContent('{"translations":["only one"]}', 2), (error) => error.code === "MODEL_FORMAT");
  assert.throws(() => parseModelContent('{"translations":["ok", 3]}', 2), (error) => error.code === "MODEL_FORMAT");
});

test("parseDeepSeekResponse maps usage and rejects truncated output", () => {
  const parsed = parseDeepSeekResponse(
    {
      choices: [{ finish_reason: "stop", message: { content: '{"translations":["你好"]}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_cache_hit_tokens: 3 }
    },
    1
  );
  assert.deepEqual(parsed.translations, ["你好"]);
  assert.deepEqual(parsed.usage, {
    inputTokens: 10,
    outputTokens: 2,
    totalTokens: 12,
    cachedInputTokens: 3
  });
  assert.throws(
    () =>
      parseDeepSeekResponse(
        { choices: [{ finish_reason: "length", message: { content: '{"translations":["你好"]}' } }] },
        1
      ),
    (error) => error.code === "RESPONSE_TRUNCATED"
  );
});

test("errorFromHttp maps common DeepSeek statuses to safe Chinese messages", () => {
  const cases = [
    [400, "BAD_REQUEST", false],
    [401, "AUTH_ERROR", false],
    [402, "INSUFFICIENT_BALANCE", false],
    [429, "RATE_LIMIT", true],
    [500, "SERVER_ERROR", true],
    [502, "SERVER_ERROR", true]
  ];
  for (const [status, code, retryable] of cases) {
    const error = errorFromHttp(status, '{"error":{"message":"secret upstream details"}}');
    assert.ok(error instanceof TranslateError);
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.doesNotMatch(error.message, /secret upstream details/);
  }
});

test("serializeError never includes an attached API key", () => {
  const error = new TranslateError("AUTH_ERROR", "API Key 无效");
  error.apiKey = "should-not-appear";
  const serialized = serializeError(error);
  assert.deepEqual(Object.keys(serialized).sort(), ["code", "message", "retryable", "status"]);
  assert.doesNotMatch(JSON.stringify(serialized), /should-not-appear/);
});

test("fetchTextWithTimeout aborts and maps to TIMEOUT", async () => {
  const hangingFetch = (url, options) =>
    new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error("Aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  await assert.rejects(
    fetchTextWithTimeout(hangingFetch, "https://example.invalid", {}, 10),
    (error) => error.code === "TIMEOUT" && error.retryable === true
  );
});

test("fetchTextWithTimeout maps a thrown network error to retryable NETWORK_ERROR", async () => {
  const rejectingFetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    fetchTextWithTimeout(rejectingFetch, "https://example.invalid", {}, 1000),
    (error) => error.code === "NETWORK_ERROR" && error.retryable === true
  );
});

test("callDeepSeek sends bearer auth, parses response and never returns request headers", async () => {
  let captured;
  const fakeFetch = async (url, options) => {
    captured = { url, options };
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"translations":["你好，世界"]}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  const result = await callDeepSeek({
    apiKey: "unit-test-key",
    model: "deepseek-chat",
    texts: ["Hello, world"],
    targetLang: "zh-CN",
    fetchImpl: fakeFetch
  });
  assert.deepEqual(result.translations, ["你好，世界"]);
  assert.equal(captured.url, "https://api.deepseek.com/chat/completions");
  assert.equal(captured.options.headers.Authorization, "Bearer unit-test-key");
  assert.equal(JSON.parse(captured.options.body).model, "deepseek-chat");
  assert.doesNotMatch(JSON.stringify(result), /unit-test-key/);
});

test("callDeepSeek rejects when API key is empty without hitting the network", async () => {
  let called = false;
  await assert.rejects(
    callDeepSeek({
      apiKey: "",
      model: "deepseek-chat",
      texts: ["Hello"],
      targetLang: "zh-CN",
      fetchImpl: async () => {
        called = true;
      }
    }),
    (error) => error.code === "MISSING_API_KEY"
  );
  assert.equal(called, false);
});

test("chunkIndices respects item count and character budgets", () => {
  assert.deepEqual(chunkIndices([10, 20, 30, 40], { maxChars: 50, maxItems: 2 }), [[0, 1], [2], [3]]);
  assert.deepEqual(chunkIndices([], { maxChars: 50, maxItems: 2 }), []);
  assert.deepEqual(chunkIndices([40, 40, 5], { maxChars: 50, maxItems: 10 }), [[0], [1, 2]]);
  assert.deepEqual(chunkIndices([100, 100], { maxChars: 50, maxItems: 10 }), [[0], [1]]);
});

test("cacheKeyMaterial separates target languages and providers", () => {
  const direct = { providerMode: "direct", model: "deepseek-chat", backendUrl: "http://a" };
  const backendA = { providerMode: "backend", model: "deepseek-chat", backendUrl: "http://a", };
  const backendB = { providerMode: "backend", model: "deepseek-chat", backendUrl: "http://b" };
  const zh = cacheKeyMaterial({ targetLang: "zh-CN", settings: direct, text: "Hello" });
  const en = cacheKeyMaterial({ targetLang: "en", settings: direct, text: "Hello" });
  assert.notEqual(zh, en);
  assert.notEqual(
    cacheKeyMaterial({ targetLang: "zh-CN", settings: direct, text: "Hello" }),
    cacheKeyMaterial({ targetLang: "zh-CN", settings: backendA, text: "Hello" })
  );
  assert.notEqual(
    cacheKeyMaterial({ targetLang: "zh-CN", settings: backendA, text: "Hello" }),
    cacheKeyMaterial({ targetLang: "zh-CN", settings: backendB, text: "Hello" })
  );
});

test("sha256Hex is stable lowercase SHA-256", async () => {
  assert.equal(
    await sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
});
