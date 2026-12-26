import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSystemPrompt,
  createServer,
  parseTranslations,
  readDotEnv,
  resolveConfig,
  validateRequest
} from "../../backend/server.mjs";

function upstreamSuccess(translations) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "stop",
          message: { content: JSON.stringify({ translations }) }
        }
      ],
      usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 }
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

async function startTestServer({ env = {}, fetchImpl, log = () => {} } = {}) {
  const baseEnv = {
    DEEPSEEK_API_KEY: "unit-fake-key",
    DEEPSEEK_MODEL: "deepseek-chat",
    LOG_REQUESTS: "0",
    ...env
  };
  const server = createServer({ env: baseEnv, fetchImpl, log });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

async function postTranslate(base, body, headers = {}) {
  return fetch(`${base}/api/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
}

test("config reads defaults and env overrides", () => {
  const config = resolveConfig({ DEEPSEEK_API_KEY: "k", ALLOWED_ORIGINS: "https://a.test,https://b.test", RATE_LIMIT_PER_MINUTE: "7" });
  assert.equal(config.apiKey, "k");
  assert.equal(config.model, "deepseek-chat");
  assert.equal(config.port, 8787);
  assert.deepEqual(config.allowedOrigins, ["https://a.test", "https://b.test"]);
  assert.equal(config.rateLimitPerMinute, 7);
  assert.equal(resolveConfig({}).apiKey, "");
});

test("missing .env returns empty object", () => {
  assert.deepEqual(readDotEnv("does-not-exist.env"), {});
});

test("buildSystemPrompt mentions the target language and strict JSON contract", () => {
  const prompt = buildSystemPrompt("zh-CN");
  assert.match(prompt, /Simplified Chinese \(zh-CN\)/);
  assert.match(prompt, /translations/);
  assert.match(prompt, /不要在译文内部添加换行/);
});

test("parseTranslations validates shape, count and empty strings", () => {
  assert.deepEqual(parseTranslations('{"translations":["甲","乙"]}', 2), ["甲", "乙"]);
  assert.throws(() => parseTranslations("bad json", 1), (error) => error.code === "UPSTREAM_BAD_RESPONSE");
  assert.throws(() => parseTranslations('{"translations":["甲"]}', 2), (error) => error.code === "UPSTREAM_BAD_RESPONSE");
  assert.throws(() => parseTranslations('{"translations":["甲"," "]}', 2), (error) => error.code === "UPSTREAM_BAD_RESPONSE");
});

test("validateRequest accepts valid input and rejects invalid input", () => {
  assert.deepEqual(validateRequest({ targetLang: "zh-CN", texts: ["Hello"] }), {
    texts: ["Hello"],
    targetLang: "zh-CN"
  });
  assert.throws(() => validateRequest(null), (error) => error.status === 400);
  assert.throws(() => validateRequest({ targetLang: "zh-CN", texts: [] }), (error) => error.code === "INVALID_TEXTS");
  assert.throws(() => validateRequest({ targetLang: "xx", texts: ["Hi"] }), (error) => error.code === "INVALID_LANGUAGE");
  assert.throws(() => validateRequest({ targetLang: "zh-CN", texts: [" "] }), (error) => error.code === "INVALID_TEXTS");
  assert.throws(
    () => validateRequest({ targetLang: "zh-CN", texts: Array.from({ length: 21 }, () => "Hi") }),
    (error) => error.code === "TOO_MANY_TEXTS"
  );
  assert.throws(
    () => validateRequest({ targetLang: "zh-CN", texts: ["x".repeat(3001)] }),
    (error) => error.code === "TEXT_TOO_LONG"
  );
});

test("GET /health reports configuration without revealing secrets", async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(app.base + "/health");
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.configured, true);
    assert.equal(data.model, "deepseek-chat");
    assert.doesNotMatch(JSON.stringify(data), /unit-fake-key/);
  } finally {
    await app.close();
  }
});

test("CORS preflight allows extension origins and rejects unknown web origins", async () => {
  const app = await startTestServer();
  try {
    const preflight = await fetch(app.base + "/api/translate", {
      method: "OPTIONS",
      headers: {
        Origin: "chrome-extension://abcdefghijklmnop",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,authorization"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "chrome-extension://abcdefghijklmnop");
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /Authorization/);

    const denied = await fetch(app.base + "/health", { headers: { Origin: "https://evil.example" } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    const deniedData = await denied.json();
    assert.equal(deniedData.error.code, "ORIGIN_NOT_ALLOWED");

    const allowed = await fetch(app.base + "/health", { headers: { Origin: "https://evil.example" } });
    assert.equal(allowed.status, 403);
  } finally {
    await app.close();
  }
});

test("allowed web origins from env are accepted", async () => {
  const app = await startTestServer({ env: { ALLOWED_ORIGINS: "https://allowed.example" } });
  try {
    const res = await fetch(app.base + "/health", { headers: { Origin: "https://allowed.example" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://allowed.example");
  } finally {
    await app.close();
  }
});

test("successful POST calls DeepSeek correctly and returns translations + usage", async () => {
  let captured;
  const fakeFetch = async (url, options) => {
    captured = { url, options };
    return upstreamSuccess(["你好", "今天好吗？"]);
  };
  const app = await startTestServer({ fetchImpl: fakeFetch });
  try {
    const res = await postTranslate(
      app.base,
      { targetLang: "zh-CN", texts: ["Hello", "How are you?"] },
      { Origin: "chrome-extension://abcdefghijklmnop" }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "chrome-extension://abcdefghijklmnop");
    const data = await res.json();
    assert.deepEqual(data.translations, ["你好", "今天好吗？"]);
    assert.deepEqual(data.usage, { inputTokens: 30, outputTokens: 8, totalTokens: 38, cachedInputTokens: 0 });

    assert.equal(captured.url, "https://api.deepseek.com/chat/completions");
    assert.equal(captured.options.headers.Authorization, "Bearer unit-fake-key");
    const sent = JSON.parse(captured.options.body);
    assert.equal(sent.model, "deepseek-chat");
    assert.equal(sent.stream, false);
    assert.deepEqual(sent.response_format, { type: "json_object" });
    assert.deepEqual(JSON.parse(sent.messages[1].content), ["Hello", "How are you?"]);
    assert.equal(sent.messages[0].role, "system");
  } finally {
    await app.close();
  }
});

test("ACCESS_TOKEN is enforced when configured", async () => {
  const app = await startTestServer({
    env: { ACCESS_TOKEN: "shared-secret-token" },
    fetchImpl: async () => upstreamSuccess(["你好"])
  });
  try {
    const noAuth = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
    assert.equal(noAuth.status, 401);
    assert.equal((await noAuth.json()).error.code, "BACKEND_UNAUTHORIZED");

    const wrong = await postTranslate(
      app.base,
      { targetLang: "zh-CN", texts: ["Hello"] },
      { Authorization: "Bearer wrong" }
    );
    assert.equal(wrong.status, 401);

    const ok = await postTranslate(
      app.base,
      { targetLang: "zh-CN", texts: ["Hello"] },
      { Authorization: "Bearer shared-secret-token" }
    );
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).translations, ["你好"]);
  } finally {
    await app.close();
  }
});

test("unknown routes and methods return JSON errors", async () => {
  const app = await startTestServer();
  try {
    const notFound = await fetch(app.base + "/api/nope");
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.json()).error.code, "NOT_FOUND");

    const method = await fetch(app.base + "/api/translate");
    assert.equal(method.status, 405);
    assert.equal((await method.json()).error.code, "METHOD_NOT_ALLOWED");

    const badJson = await fetch(app.base + "/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json"
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, "INVALID_JSON");
  } finally {
    await app.close();
  }
});

test("missing DEEPSEEK_API_KEY returns a clear setup error without calling upstream", async () => {
  let called = false;
  const app = await startTestServer({
    env: { DEEPSEEK_API_KEY: "" },
    fetchImpl: async () => {
      called = true;
      return upstreamSuccess(["你好"]);
    }
  });
  try {
    const res = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
    assert.equal(res.status, 503);
    const data = await res.json();
    assert.equal(data.error.code, "BACKEND_NOT_CONFIGURED");
    assert.match(data.error.message, /DEEPSEEK_API_KEY/);
    assert.equal(called, false);
    const health = await (await fetch(app.base + "/health")).json();
    assert.equal(health.configured, false);
  } finally {
    await app.close();
  }
});

test("upstream auth/balance errors are mapped and do not expose upstream bodies or keys", async () => {
  for (const [status, expectedCode] of [
    [401, "UPSTREAM_AUTH_ERROR"],
    [402, "UPSTREAM_INSUFFICIENT_BALANCE"],
    [429, "UPSTREAM_RATE_LIMITED"],
    [500, "UPSTREAM_UNAVAILABLE"]
  ]) {
    const app = await startTestServer({
      fetchImpl: async () =>
        new Response('{"error":{"message":"raw secret upstream text"}}', {
          status,
          headers: { "Content-Type": "application/json" }
        })
    });
    try {
      const res = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
      const data = await res.json();
      assert.equal(data.error.code, expectedCode, `HTTP ${status}`);
      assert.doesNotMatch(JSON.stringify(data), /raw secret upstream text|unit-fake-key/);
    } finally {
      await app.close();
    }
  }
});

test("malformed upstream content returns UPSTREAM_BAD_RESPONSE", async () => {
  const app = await startTestServer({
    fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "not json" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
  });
  try {
    const res = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "UPSTREAM_BAD_RESPONSE");
  } finally {
    await app.close();
  }
});

test("per-IP rate limit returns 429 after the configured number of requests", async () => {
  const app = await startTestServer({
    env: { RATE_LIMIT_PER_MINUTE: "2" },
    fetchImpl: async () => upstreamSuccess(["你好"])
  });
  try {
    for (let i = 0; i < 2; i += 1) {
      const res = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
      assert.equal(res.status, 200);
    }
    const limited = await postTranslate(app.base, { targetLang: "zh-CN", texts: ["Hello"] });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, "RATE_LIMITED");
    assert.ok(limited.headers.get("retry-after"));
  } finally {
    await app.close();
  }
});

test("request logging records only method/path/status/duration, never bodies or keys", async () => {
  const logs = [];
  const app = await startTestServer({
    env: { LOG_REQUESTS: "1" },
    log: (line) => logs.push(line),
    fetchImpl: async () => upstreamSuccess(["你好"])
  });
  try {
    const res = await postTranslate(app.base, {
      targetLang: "zh-CN",
      texts: ["CONFIDENTIAL PAGE PARAGRAPH"]
    });
    assert.equal(res.status, 200);
    assert.ok(logs.length >= 1);
    const output = logs.join("\n");
    assert.doesNotMatch(output, /CONFIDENTIAL PAGE PARAGRAPH/);
    assert.doesNotMatch(output, /unit-fake-key/);
    assert.match(output, /POST \/api\/translate 200 \d+ms/);
  } finally {
    await app.close();
  }
});

test("oversized request body gets 413", async () => {
  const app = await startTestServer({ fetchImpl: async () => upstreamSuccess(["你好"]) });
  try {
    const huge = JSON.stringify({ targetLang: "zh-CN", texts: ["x".repeat(3000)], pad: "z".repeat(150000) });
    const res = await fetch(app.base + "/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: huge
    });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.code, "PAYLOAD_TOO_LARGE");
  } finally {
    await app.close();
  }
});
