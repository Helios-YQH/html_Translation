import { chromium } from "playwright-core";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve("extension");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "blt-probe-"));
console.log("launching", ext, profile);
const ctx = await chromium.launchPersistentContext(profile, { channel: "msedge", headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--no-first-run"], viewport: { width: 1440, height: 900 } });
let sw = ctx.serviceWorkers()[0];
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 }).catch(e => { console.log("no sw", e.message); return null; });
console.log("sw", sw?.url());
const pages = ctx.pages(); console.log("pages", pages.length, pages.map(p=>p.url()));
if (sw) { console.log("manifest", await sw.evaluate(() => chrome.runtime.getManifest().name)); await sw.evaluate(async () => { await chrome.storage.local.set({ settings: { targetLang: "zh-CN", providerMode: "direct", apiKey: "test-probe", model: "deepseek-chat", selectionEnabled: true, subtitleEnabled: true, backendUrl: "http://127.0.0.1:8787", backendToken: "" } }); }); console.log("settings set"); }
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true });
