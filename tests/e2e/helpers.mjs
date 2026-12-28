import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const FIXTURE_DIR = path.join(PROJECT_ROOT, "tests", "fixtures");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".vtt": "text/vtt; charset=utf-8",
  ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8"
};

/** Read a .env file without printing or logging any values. */
export function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index <= 0 || line.trim().startsWith("#")) continue;
    result[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return result;
}

export async function deepSeekKeyFromEnv() {
  const env = readEnvFile(path.join(PROJECT_ROOT, "backend", ".env"));
  const key = env.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DEEPSEEK_API_KEY is not configured in backend/.env");
  return key;
}

/** A tiny static server with Range support (needed for video seeking). */
export async function startStaticServer(rootDir = FIXTURE_DIR) {
  const root = path.resolve(rootDir);
  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, "http://127.0.0.1");
      let pathname = decodeURIComponent(requestUrl.pathname);
      if (pathname === "/") pathname = "/index.html";
      const target = path.resolve(root, "." + pathname);
      if (!target.startsWith(root + path.sep) && target !== root) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      let stat;
      try {
        stat = await fsp.stat(target);
      } catch {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (stat.isDirectory()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const type = MIME[path.extname(target).toLowerCase()] || "application/octet-stream";
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match) {
          let start = match[1] ? Number(match[1]) : 0;
          let end = match[2] ? Number(match[2]) : stat.size - 1;
          if (!match[1] && match[2]) {
            start = Math.max(0, stat.size - Number(match[2]));
            end = stat.size - 1;
          }
          end = Math.min(end, stat.size - 1);
          if (start <= end) {
            res.writeHead(206, {
              "Content-Type": type,
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${stat.size}`,
              "Content-Length": end - start + 1,
              "Cache-Control": "no-store"
            });
            fs.createReadStream(target, { start, end }).pipe(res);
            return;
          }
        }
      }
      res.writeHead(200, {
        "Content-Type": type,
        "Accept-Ranges": "bytes",
        "Content-Length": stat.size,
        "Cache-Control": "no-store"
      });
      fs.createReadStream(target).pipe(res);
    } catch (error) {
      res.writeHead(500);
      res.end(String(error?.message || error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  };
}

export async function launchExtension({ headless = true, viewport = { width: 1440, height: 950 } } = {}) {
  const extensionPath = path.join(PROJECT_ROOT, "extension");
  const resultsDir = path.join(PROJECT_ROOT, "test-results");
  fs.mkdirSync(resultsDir, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(resultsDir, "blt-e2e-"));
  let context;
  async function close() {
    await context?.close().catch(() => {});
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: process.env.BLT_BROWSER_CHANNEL || "chromium",
      executablePath: process.env.BLT_BROWSER_EXECUTABLE || undefined,
      headless,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        "--no-first-run",
        "--autoplay-policy=no-user-gesture-required"
      ],
      viewport,
      deviceScaleFactor: 1
    });
    const worker = context.serviceWorkers()[0] ||
      await context.waitForEvent("serviceworker", { timeout: 15000 });
    return { context, worker, extensionId: new URL(worker.url()).host, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function setExtensionSettings(worker, patch) {
  await worker.evaluate(async (nextPatch) => {
    const stored = await chrome.storage.local.get("settings");
    const merged = { ...(stored.settings || {}), ...nextPatch };
    await chrome.storage.local.set({ settings: merged });
  }, patch);
}

export async function getActiveTabId(worker) {
  return worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs[0]?.id;
  });
}

export async function sendToTab(worker, tabId, message) {
  return worker.evaluate(
    async ({ tabId: id, message: payload }) => {
      try {
        return await chrome.tabs.sendMessage(id, payload);
      } catch (error) {
        return { ok: false, transportError: String(error?.message || error) };
      }
    },
    { tabId, message }
  );
}

export async function waitForPageDone(worker, tabId, timeoutMs = 180000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await sendToTab(worker, tabId, { type: "GET_PAGE_STATE" });
    if (last?.ok) {
      const state = last.state;
      if (state.status === "error") throw new Error(`Translation failed: ${state.error}`);
      if (state.status === "done" && state.active) return state;
    }
    await sleep(450);
  }
  throw new Error(`Timed out waiting for page translation: ${JSON.stringify(last)}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeout = 30000, interval = 200, message = "condition" } = {}) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${message}${lastError ? `: ${lastError.message}` : ""}`);
}
