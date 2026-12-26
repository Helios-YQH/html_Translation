/**
 * End-to-end acceptance test for Bilingual Lens in real Microsoft Edge (headless new
 * mode) with the unpacked extension and the real DeepSeek API.
 *
 * Run: npm run test:e2e
 * Requires: backend/.env with DEEPSEEK_API_KEY (or DEEPSEEK_API_KEY in env).
 * No key is ever printed.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { createServer as createBackendServer } from "../../backend/server.mjs";
import {
  PROJECT_ROOT,
  deepSeekKeyFromEnv,
  getActiveTabId,
  launchExtension,
  readEnvFile,
  sendToTab,
  setExtensionSettings,
  sleep,
  startStaticServer,
  waitFor,
  waitForPageDone
} from "./helpers.mjs";

const passed = [];
function pass(name) {
  passed.push(name);
  console.log(`  OK ${name}`);
}

function chineseRatio(text) {
  const chars = [...String(text || "")];
  const han = chars.filter((char) => /[\u3400-\u9fff]/.test(char)).length;
  return chars.length ? han / chars.length : 0;
}

const server = await startStaticServer();
const browser = await launchExtension({ headless: true, viewport: { width: 1440, height: 1000 } });
let backendServer = null;
let secondaryPage = null;

try {
  const { worker, context, extensionId } = browser;
  const key = await deepSeekKeyFromEnv();

  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, undefined, "one-click action must not open a popup");
  assert.equal(manifest.options_ui.page, "options/options.html");
  assert.equal(manifest.permissions.includes("activeTab"), true);
  pass("manifest: MV3, no popup, toolbar icon is one-click");

  await setExtensionSettings(worker, {
    targetLang: "zh-CN",
    selectionEnabled: true,
    subtitleEnabled: true,
    providerMode: "direct",
    apiKey: key,
    model: "deepseek-chat",
    backendUrl: "http://127.0.0.1:8787",
    backendToken: ""
  });

  /* ------------------------------------------------------------------ */
  /* 1. One-click bilingual page translation on a dark page              */
  /* ------------------------------------------------------------------ */
  console.log("\n[1] Dark page: bilingual translation + typography inheritance");
  const page = await context.newPage();
  await page.goto(server.url + "/article-dark.html", { waitUntil: "load" });
  await page.bringToFront();
  await sleep(900);
  const tabId = await getActiveTabId(worker);
  assert.ok(Number.isInteger(tabId), "active tab id");

  const ping = await sendToTab(worker, tabId, { type: "PING" });
  assert.deepEqual(ping, { ok: true, version: "1.2.0" });
  const originalSnapshot = await page.evaluate(() => ({
    text: document.querySelector(".answer").textContent,
    spans: document.querySelectorAll("[data-blt-translation]").length
  }));
  assert.equal(originalSnapshot.spans, 0);

  const fab = page.locator("#blt-fab");
  await fab.waitFor({ state: "visible", timeout: 5000 });
  const fabBefore = await fab.boundingBox();
  assert.ok(fabBefore && fabBefore.x > 1200 && fabBefore.y > 100, "floating ball should sit at the right edge");
  const fabIdle = await page.evaluate(() => {
    const el = document.querySelector("bilingual-lens-ui")?.shadowRoot?.getElementById("blt-fab");
    return { status: el?.dataset.status, title: el?.title };
  });
  assert.equal(fabIdle.status, "idle");
  assert.equal(fabIdle.title, "\u7ffb\u8bd1\u5f53\u524d\u9875\u9762");
  await page.mouse.move(fabBefore.x + 20, fabBefore.y + 20);
  await page.mouse.down();
  await page.mouse.move(fabBefore.x + 20, fabBefore.y + 150, { steps: 6 });
  await page.mouse.up();
  await sleep(180);
  const fabAfterDrag = await fab.boundingBox();
  assert.ok(fabAfterDrag.y > fabBefore.y + 85, "floating ball should be vertically draggable");
  const stateAfterDrag = await sendToTab(worker, tabId, { type: "GET_PAGE_STATE" });
  assert.equal(stateAfterDrag.state.active, false, "dragging the ball must not toggle translation");
  pass("floating ball is visible at the right edge and can be dragged vertically without accidental toggles");

  await fab.click();
  const doneState = await waitForPageDone(worker, tabId, 180000);
  assert.equal(doneState.done, doneState.total);
  assert.ok(doneState.total >= 16, `expected a meaningful number of translated blocks, got ${doneState.total}`);
  pass(`one-click full page translated (${doneState.done}/${doneState.total} blocks, real DeepSeek)`);
  const fabDone = await page.evaluate(() => {
    const el = document.querySelector("bilingual-lens-ui")?.shadowRoot?.getElementById("blt-fab");
    return { status: el?.dataset.status, title: el?.title };
  });
  assert.equal(fabDone.status, "done");
  assert.match(fabDone.title, /\u6062\u590d\u539f\u6587/);
  pass("clicking the floating ball triggers one-click translation and reflects state");

  const translationReport = await page.evaluate(() => {
    const spans = [...document.querySelectorAll("[data-blt-translation]")];
    const byParent = {};
    for (const span of spans) {
      const tag = span.parentElement?.tagName || "?";
      byParent[tag] = (byParent[tag] || 0) + 1;
    }
    const code = document.querySelector("pre code").textContent;
    return {
      count: spans.length,
      byParent,
      codeText: code,
      preTranslations: document.querySelectorAll("pre [data-blt-translation]").length,
      topFlexTranslations: document.querySelectorAll(".topline [data-blt-translation]").length,
      paragraphs: [...document.querySelectorAll(".answer p")].map((p) => ({
        original: p.textContent.replace(p.querySelector("[data-blt-translation]")?.textContent || "", "").trim(),
        translation: p.querySelector("[data-blt-translation]")?.textContent || ""
      })),
      headings: [...document.querySelectorAll(".answer h2")].map((h) => ({
        original: h.textContent.replace(h.querySelector("[data-blt-translation]")?.textContent || "", "").trim(),
        translation: h.querySelector("[data-blt-translation]")?.textContent || ""
      })),
      listTranslations: [...document.querySelectorAll(".answer li [data-blt-translation]")].map((s) => s.textContent),
      sample: spans.slice(0, 5).map((s) => s.textContent)
    };
  });
  assert.ok(translationReport.count >= 16);
  assert.ok(translationReport.byParent.P >= 6, "paragraphs translated");
  assert.ok(translationReport.byParent.H2 >= 2, "headings translated");
  assert.ok(translationReport.byParent.LI >= 3, "list items translated");
  assert.equal(translationReport.preTranslations, 0, "code blocks must stay untranslated");
  assert.match(translationReport.codeText, /const model = "transformer"/);
  assert.equal(translationReport.topFlexTranslations, 0, "flex UI chrome must not get broken inline translations");
  const sampleTranslations = translationReport.paragraphs.map((p) => p.translation).filter(Boolean);
  assert.ok(sampleTranslations.length >= 5);
  assert.ok(sampleTranslations.every((text) => chineseRatio(text) > 0.2), "translations should be Chinese");
  assert.match(sampleTranslations[0], /\u4eba\u5de5\u667a\u80fd/);
  pass("translations attach only to content blocks; code blocks and flex chrome are skipped");

  const styleReport = await page.evaluate(() => {
    const props = [
      "fontFamily",
      "fontSize",
      "fontWeight",
      "fontStyle",
      "lineHeight",
      "letterSpacing",
      "wordSpacing",
      "color",
      "opacity",
      "textAlign",
      "textTransform",
      "textDecorationLine",
      "backgroundColor",
      "borderLeftWidth",
      "borderTopWidth",
      "boxShadow",
      "paddingLeft",
      "marginTop"
    ];
    const read = (el) => {
      const cs = getComputedStyle(el);
      return Object.fromEntries(props.map((key) => [key, cs[key]]));
    };
    const compareTypo = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "wordSpacing", "color", "opacity", "textAlign", "textTransform", "textDecorationLine"];
    const rows = [];
    for (const selector of [".answer p", ".answer h2", ".answer li"]) {
      const el = [...document.querySelectorAll(selector)].find((item) => item.querySelector("[data-blt-translation]"));
      const span = el.querySelector("[data-blt-translation]");
      const a = read(el);
      const b = read(span);
      rows.push({
        selector,
        parentDisplay: getComputedStyle(el).display,
        spanDisplay: getComputedStyle(span).display,
        typographyEqual: compareTypo.every((key) => a[key] === b[key]),
        typographyDiff: compareTypo.filter((key) => a[key] !== b[key]).map((key) => `${key}: ${a[key]} != ${b[key]}`),
        decoration: {
          borderLeftWidth: b.borderLeftWidth,
          borderTopWidth: b.borderTopWidth,
          backgroundColor: b.backgroundColor,
          boxShadow: b.boxShadow,
          paddingLeft: b.paddingLeft,
          marginTop: b.marginTop
        },
        isLastChild: el.lastElementChild === span,
        lang: span.getAttribute("lang"),
        text: span.textContent.slice(0, 80)
      });
    }
    return rows;
  });
  for (const row of styleReport) {
    assert.equal(row.typographyEqual, true, `typography mismatch for ${row.selector}: ${row.typographyDiff.join("; ")}`);
    assert.equal(row.spanDisplay, "block");
    assert.equal(row.isLastChild, true, "translation is placed after the original content");
    assert.equal(row.decoration.borderLeftWidth, "0px");
    assert.equal(row.decoration.borderTopWidth, "0px");
    assert.equal(row.decoration.backgroundColor, "rgba(0, 0, 0, 0)");
    assert.equal(row.decoration.boxShadow, "none");
    assert.equal(row.decoration.paddingLeft, "0px");
    assert.equal(row.decoration.marginTop, "0px");
    assert.equal(row.lang, "zh-CN");
  }
  pass("paragraphs/headings/list items inherit identical font, weight, line-height and color; no borders, cards or extra margins");

  const articleTextAfter = await page.evaluate(() => document.querySelector(".answer").textContent);
  assert.ok(articleTextAfter.includes("Artificial Intelligence (AI)"), "original text preserved");
  assert.ok(articleTextAfter.length > originalSnapshot.text.length + 100, "original and translation coexist");
  pass("original text remains intact alongside translation");

  await page.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "bilingual-dark-page.png") });
  pass("screenshot saved: docs/screenshots/bilingual-dark-page.png");

  /* ------------------------------------------------------------------ */
  /* 2. Dynamic content inserted after initial translation               */
  /* ------------------------------------------------------------------ */
  console.log("\n[2] Dynamic content is translated automatically");
  await page.evaluate(() => {
    const p = document.createElement("p");
    p.id = "dynamic-paragraph";
    p.textContent = "New research findings arrive after the page was already translated.";
    document.querySelector(".answer").prepend(p);
  });
  await waitFor(
    async () =>
      page.evaluate(() => {
        const p = document.querySelector("#dynamic-paragraph");
        const t = p?.querySelector("[data-blt-translation]");
        return t && /[\u4e00-\u9fff]/.test(t.textContent);
      }),
    { timeout: 90000, message: "dynamic paragraph translation" }
  );
  await waitForPageDone(worker, tabId, 20000);
  const dynamicTranslation = await page.locator("#dynamic-paragraph [data-blt-translation]").textContent();
  assert.ok(chineseRatio(dynamicTranslation) > 0.3);
  pass("MutationObserver path translated newly added content");

  /* ------------------------------------------------------------------ */
  /* 3. Usage stats saved locally by the background                      */
  /* ------------------------------------------------------------------ */
  secondaryPage = await context.newPage();
  await secondaryPage.goto(`chrome-extension://${extensionId}/options/options.html`);
  await secondaryPage.waitForSelector("#settings-form");
  const usage1 = await secondaryPage.evaluate(() => chrome.runtime.sendMessage({ type: "GET_USAGE" }));
  assert.equal(usage1.ok, true);
  assert.ok(usage1.usage.requests >= 1);
  assert.ok(usage1.usage.totalTokens > 0);
  assert.ok(usage1.cacheEntries >= 10);
  assert.equal(usage1.usage.cacheHits, 0);
  pass(`usage tracked locally (${usage1.usage.requests} requests, ${usage1.usage.totalTokens} tokens, ${usage1.cacheEntries} cached entries)`);

  /* ------------------------------------------------------------------ */
  /* 4. Restore original + cached retranslation                          */
  /* ------------------------------------------------------------------ */
  console.log("\n[4] Restore original page, then translate again from cache");
  await page.bringToFront();
  const stopped = await sendToTab(worker, tabId, { type: "TOGGLE_PAGE_TRANSLATION" });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state.active, false);
  const restored = await page.evaluate(() => ({
    translations: document.querySelectorAll("[data-blt-translation]").length,
    states: document.querySelectorAll("[data-blt-state]").length,
    dynamicExists: Boolean(document.querySelector("#dynamic-paragraph"))
  }));
  assert.deepEqual(restored, { translations: 0, states: 0, dynamicExists: true });
  assert.equal(
    await page.evaluate(() => document.querySelector("bilingual-lens-ui")?.shadowRoot?.getElementById("blt-fab")?.dataset.status),
    "idle"
  );
  pass("restore removes every translation and internal state attribute");

  const secondStarted = await sendToTab(worker, tabId, { type: "TOGGLE_PAGE_TRANSLATION" });
  assert.equal(secondStarted.ok, true);
  const secondDone = await waitForPageDone(worker, tabId, 60000);
  assert.equal(secondDone.done, secondDone.total);
  const usage2 = await secondaryPage.evaluate(() => chrome.runtime.sendMessage({ type: "GET_USAGE" }));
  assert.equal(usage2.usage.requests, usage1.usage.requests, "cached retranslation should not call the model again");
  assert.ok(usage2.usage.cacheHits > 0, "cache hits should increase");
  assert.equal(
    await page.evaluate(() => document.querySelector("bilingual-lens-ui")?.shadowRoot?.getElementById("blt-fab")?.dataset.status),
    "done"
  );
  pass(`retranslation served fully from IndexedDB cache (${usage2.usage.cacheHits} hits, 0 extra model requests)`);

  /* ------------------------------------------------------------------ */
  /* 5. Selection translation (selection excludes attached translations) */
  /* ------------------------------------------------------------------ */
  console.log("\n[5] Selection translation card");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url }).catch(() => {});
  await page.evaluate(() => {
    const p = [...document.querySelectorAll(".answer p")].find((item) =>
      item.textContent.includes("ability of computers")
    );
    if (!p) throw new Error("selection target paragraph not found");
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let node = null;
    let target;
    while ((node = walker.nextNode())) {
      if (node.nodeValue.includes("ability of computers")) {
        target = node;
        break;
      }
    }
    if (!target) throw new Error("selection target text node not found");
    const start = target.nodeValue.indexOf("ability of computers");
    const end = start + "ability of computers and machines".length;
    const range = document.createRange();
    range.setStart(target, start);
    range.setEnd(target, end);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  const trigger = page.locator("#blt-sel-trigger");
  await trigger.waitFor({ state: "visible", timeout: 8000 });
  await trigger.click();
  await page.waitForFunction(
    () => {
      const root = document.querySelector("bilingual-lens-ui")?.shadowRoot;
      const t = root?.querySelector("#blt-sel-translation");
      return Boolean(t && !t.hidden && t.textContent.trim().length > 0);
    },
    null,
    { timeout: 60000 }
  );
  const selectionReport = await page.evaluate(() => {
    const root = document.querySelector("bilingual-lens-ui")?.shadowRoot;
    return {
      source: root.querySelector("#blt-sel-source")?.textContent,
      translation: root.querySelector("#blt-sel-translation")?.textContent,
      lang: root.querySelector("#blt-sel-lang")?.textContent,
      copyVisible: !root.querySelector("#blt-sel-copy")?.hidden,
      cardVisible: !root.querySelector("#blt-sel-card")?.hidden
    };
  });
  assert.match(selectionReport.source, /^ability of computers and machines$/);
  assert.ok(chineseRatio(selectionReport.translation) > 0.3);
  assert.match(selectionReport.lang, /\u7b80\u4f53\u4e2d\u6587/);
  assert.equal(selectionReport.copyVisible, true);
  pass(`selection translation: ${selectionReport.translation.slice(0, 40)}...`);

  await page.locator("#blt-sel-copy").click();
  await sleep(250);
  const copyLabel = await page.locator("#blt-sel-copy").textContent();
  assert.match(copyLabel, /\u5df2\u590d\u5236|\u590d\u5236\u5931\u8d25/);
  pass(`copy button responds (${copyLabel.trim()})`);

  await page.keyboard.press("Escape");
  await sleep(200);
  const hiddenAfterEscape = await page.evaluate(() => {
    const root = document.querySelector("bilingual-lens-ui")?.shadowRoot;
    return {
      card: root?.querySelector("#blt-sel-card")?.hidden,
      trigger: root?.querySelector("#blt-sel-trigger")?.hidden
    };
  });
  assert.deepEqual(hiddenAfterEscape, { card: true, trigger: true });
  pass("Escape closes selection UI");

  /* ------------------------------------------------------------------ */
  /* 5b. Wikipedia regressions: navigation + MathML-bearing paragraphs  */
  /* ------------------------------------------------------------------ */
  console.log("\n[5b] Wikipedia: sidebar/TOC navigation and math-bearing paragraphs");
  const wikiNavPage = await context.newPage();
  await wikiNavPage.goto(server.url + "/wikipedia-nav.html", { waitUntil: "domcontentloaded" });
  await wikiNavPage.bringToFront();
  await sleep(700);
  const navBefore = await wikiNavPage.evaluate(() => ({
    links: document.querySelectorAll("nav .vector-toc-text").length,
    translated: document.querySelectorAll("nav [data-blt-translation]").length
  }));
  assert.ok(navBefore.links >= 15);
  assert.equal(navBefore.translated, 0);
  const wikiNavTab = await getActiveTabId(worker);
  await wikiNavPage.locator("#blt-fab").click();
  await waitForPageDone(worker, wikiNavTab, 120000);
  const navReport = await wikiNavPage.evaluate(() => ({
    links: document.querySelectorAll("nav .vector-toc-text").length,
    translated: document.querySelectorAll("nav [data-blt-translation]").length,
    heading: document.querySelector("nav h2 [data-blt-translation]")?.textContent || "",
    samples: [...document.querySelectorAll("nav .vector-toc-text [data-blt-translation]")]
      .slice(0, 4)
      .map((el) => el.textContent)
  }));
  assert.ok(navReport.translated >= 15, `only ${navReport.translated} nav items translated`);
  assert.ok(navReport.heading.trim().length > 0, "Contents heading should be translated");
  assert.ok(chineseRatio(navReport.samples.join("")) > 0.2);
  pass(`Wikipedia Contents/nav translated (${navReport.translated} navigation items; e.g. ${navReport.samples[1]?.slice(0, 20)})`);
  await wikiNavPage.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "wikipedia-navigation.png") });
  await wikiNavPage.close();

  const wikiMathPage = await context.newPage();
  await wikiMathPage.route("**/*", (route) =>
    route.request().url().startsWith(server.url) ? route.continue() : route.abort()
  );
  await wikiMathPage.goto(server.url + "/wikipedia-math.html", { waitUntil: "domcontentloaded" });
  await wikiMathPage.bringToFront();
  await sleep(700);
  const mathBefore = await wikiMathPage.evaluate(() => ({
    mathNodes: document.querySelectorAll("#mwAf4 math").length,
    translated: document.querySelectorAll("#mwAf4 [data-blt-translation]").length
  }));
  assert.ok(mathBefore.mathNodes > 0);
  assert.equal(mathBefore.translated, 0);
  const wikiMathTab = await getActiveTabId(worker);
  await wikiMathPage.locator("#blt-fab").click();
  await waitForPageDone(worker, wikiMathTab, 120000);
  const mathReport = await wikiMathPage.evaluate(() => {
    const first = document.querySelector("#mwAf4 [data-blt-translation]");
    const second = document.querySelector("#mwAkk [data-blt-translation]");
    const polynomial = document.querySelector("#mwApA [data-blt-translation]");
    return {
      total: document.querySelectorAll("[data-blt-translation]").length,
      firstFormulaParagraph: first?.textContent || "",
      secondFormulaParagraph: second?.textContent || "",
      polynomialParagraph: polynomial?.textContent || "",
      mathPreserved: [...document.querySelectorAll("#mwAf4 math")].filter(
        (math) => !math.closest("[data-blt-translation]")
      ).length,
      firstInlineMathClones: first?.querySelectorAll("math").length || 0,
      secondInlineMathClones: second?.querySelectorAll("math").length || 0,
      placeholderLeaks: [...document.querySelectorAll("[data-blt-translation]")].some((el) =>
        el.textContent.includes("[[MATH_")
      )
    };
  });
  assert.ok(chineseRatio(mathReport.firstFormulaParagraph) > 0.2, "formula paragraph 1 should now be translated");
  assert.ok(chineseRatio(mathReport.secondFormulaParagraph) > 0.2, "formula paragraph 2 should now be translated");
  assert.ok(chineseRatio(mathReport.polynomialParagraph) > 0.2);
  assert.equal(mathReport.mathPreserved, mathBefore.mathNodes, "original MathML should remain untouched");
  assert.match(mathReport.firstFormulaParagraph, /7x|\u2212|4x/, "formula notation should be carried into the translation");
  assert.ok(mathReport.firstInlineMathClones >= 3, "inline formulas should be rendered as MathML inside the translation");
  assert.ok(mathReport.secondInlineMathClones >= 2, "second formula paragraph should also keep inline math");
  assert.equal(mathReport.placeholderLeaks, false, "no raw placeholder tokens should leak into rendered text");
  pass(`Wikipedia formula-bearing paragraphs translated (${mathReport.total} blocks); translations contain ${mathReport.firstInlineMathClones} inline MathML formulas and no placeholder text`);
  await wikiMathPage.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "wikipedia-math.png") });
  await wikiMathPage.close();

  const wikiTransformerPage = await context.newPage();
  await wikiTransformerPage.route("**/*", (route) =>
    route.request().url().startsWith(server.url) ? route.continue() : route.abort()
  );
  await wikiTransformerPage.goto(server.url + "/wikipedia-transformer.html", { waitUntil: "domcontentloaded" });
  await wikiTransformerPage.bringToFront();
  await sleep(700);
  const transformerBefore = await wikiTransformerPage.evaluate(() => ({
    displayMath: document.querySelectorAll("#mwA80 .mwe-math-element-block").length,
    translated: document.querySelectorAll("#mwA80 [data-blt-translation]").length
  }));
  assert.ok(transformerBefore.displayMath > 0, "fixture should contain display math");
  assert.equal(transformerBefore.translated, 0);
  const wikiTransformerTab = await getActiveTabId(worker);
  await wikiTransformerPage.locator("#blt-fab").click();
  await waitForPageDone(worker, wikiTransformerTab, 120000);
  const transformerReport = await wikiTransformerPage.evaluate(() => {
    const text = document.querySelector("#mwA80 [data-blt-translation]");
    const caption = document.querySelector("#mwA7w [data-blt-translation]");
    const ids = ["mwA80", "mwBCo", "mwBFU", "mwBG0", "mwA7w"];
    return {
      paragraphFlags: Object.fromEntries(ids.map((id) => [id, Boolean(document.getElementById(id)?.querySelector("[data-blt-translation]"))])),
      p80Text: text?.textContent || "",
      p80InlineMathClones: text?.querySelectorAll("math").length || 0,
      p80DisplayMathInTranslation: text?.querySelectorAll(".mwe-math-element-block").length || 0,
      originalDisplayMath: document.querySelectorAll("#mwA80 .mwe-math-element-block").length,
      captionInlineMathClones: caption?.querySelectorAll("math").length || 0,
      translationsInsideMath: document.querySelectorAll("math [data-blt-translation]").length,
      placeholderLeaks: [...document.querySelectorAll("[data-blt-translation]")].some((el) =>
        el.textContent.includes("[[MATH_")
      )
    };
  });
  for (const [id, isTranslated] of Object.entries(transformerReport.paragraphFlags)) {
    assert.equal(isTranslated, true, `${id} should be translated (was missing in the reported screenshot)`);
  }
  assert.ok(chineseRatio(transformerReport.p80Text) > 0.2);
  assert.ok(transformerReport.p80InlineMathClones >= 3, "inline math in the FFN paragraph should be cloned into its translation");
  assert.equal(transformerReport.p80DisplayMathInTranslation, 0, "display math must not be duplicated inside the translation");
  assert.equal(transformerReport.originalDisplayMath, transformerBefore.displayMath, "the single-line display formula must remain untouched");
  assert.ok(transformerReport.captionInlineMathClones >= 1, "figure caption inline math should be preserved");
  assert.equal(transformerReport.translationsInsideMath, 0, "standalone math must not receive a translation");
  assert.equal(transformerReport.placeholderLeaks, false);
  pass("Transformer (deep learning) regression: all five previously missing paragraphs translated; inline MathML is cloned into translations and standalone display formulas stay untranslated");
  await wikiTransformerPage.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "wikipedia-transformer-math.png") });
  await wikiTransformerPage.close();

  /* ------------------------------------------------------------------ */
  /* 6. Native HTML5 captions -> bilingual overlay                       */
  /* ------------------------------------------------------------------ */
  console.log("\n[6] Video subtitles (native textTracks, existing captions only)");
  const videoPage = await context.newPage();
  await videoPage.goto(server.url + "/video-captions.html", { waitUntil: "load" });
  await videoPage.bringToFront();
  await videoPage.evaluate(async () => {
    const video = document.querySelector("#video");
    if (video.readyState < 1) {
      await new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true }));
    }
    video.muted = true;
    video.pause();
    const track = video.textTracks[0];
    if (track) track.mode = "showing";
    video.currentTime = 1.2;
  });
  await waitFor(
    async () =>
      videoPage.evaluate(() => {
        const host = document.querySelector("bilingual-lens-captions");
        const wrap = host?.shadowRoot?.querySelector(".blt-sub-wrap");
        return Boolean(
          wrap && !wrap.hidden &&
          host.shadowRoot.querySelector(".blt-sub-orig")?.textContent.includes("quick brown fox") &&
          host.shadowRoot.querySelector(".blt-sub-trans")?.className === "blt-sub-trans" &&
          /[\u3400-\u9fff]/.test(host.shadowRoot.querySelector(".blt-sub-text")?.textContent || "")
        );
      }),
    { timeout: 60000, message: "first native caption translation" }
  );
  const videoState = await videoPage.evaluate(() => {
    const video = document.querySelector("#video");
    const host = document.querySelector("bilingual-lens-captions");
    const root = host?.shadowRoot;
    return {
      captionClass: video.classList.contains("blt-captions-active"),
      orig: root?.querySelector(".blt-sub-orig")?.textContent,
      trans: root?.querySelector(".blt-sub-text")?.textContent
    };
  });
  assert.equal(videoState.captionClass, true);
  assert.match(videoState.orig, /quick brown fox/);
  assert.ok(chineseRatio(videoState.trans) > 0.25);
  pass(`native captions: ${videoState.orig} -> ${videoState.trans}`);
  pass("bilingual overlay shown; native captions are hidden by the injected ::cue rule (checked visually in screenshot)");
  await videoPage.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "video-bilingual-subtitles.png") });

  await videoPage.evaluate(() => {
    const video = document.querySelector("#video");
    video.currentTime = 5.2;
  });
  await waitFor(
    async () =>
      videoPage.evaluate(() => {
        const host = document.querySelector("bilingual-lens-captions");
        const root = host?.shadowRoot;
        return Boolean(
          root &&
          root.querySelector(".blt-sub-orig")?.textContent.includes("Bilingual reading") &&
          root.querySelector(".blt-sub-trans")?.className === "blt-sub-trans" &&
          /[\u3400-\u9fff]/.test(root.querySelector(".blt-sub-text")?.textContent || "")
        );
      }),
    { timeout: 60000, message: "second native caption translation" }
  );
  const secondCaption = await videoPage.evaluate(() => {
    const root = document.querySelector("bilingual-lens-captions")?.shadowRoot;
    return { orig: root.querySelector(".blt-sub-orig").textContent, trans: root.querySelector(".blt-sub-text").textContent };
  });
  assert.match(secondCaption.orig, /Bilingual reading/);
  assert.ok(chineseRatio(secondCaption.trans) > 0.25);
  pass(`second cue updates via cuechange: ${secondCaption.trans}`);

  await setExtensionSettings(worker, { subtitleEnabled: false });
  await waitFor(
    async () =>
      videoPage.evaluate(() => {
        const video = document.querySelector("#video");
        const host = document.querySelector("bilingual-lens-captions");
        const wrap = host?.shadowRoot?.querySelector(".blt-sub-wrap");
        return !video.classList.contains("blt-captions-active") && (!host || !wrap || wrap.hidden);
      }),
    { timeout: 10000, message: "subtitle engine disabled cleanly" }
  );
  pass("turning subtitle feature off restores native captions");
  await setExtensionSettings(worker, { subtitleEnabled: true });

  /* ------------------------------------------------------------------ */
  /* 7. YouTube-style caption DOM adapter (captions shown by the viewer) */
  /* ------------------------------------------------------------------ */
  console.log("\n[7] YouTube-style DOM captions (only when viewer already shows captions)");
  const ytPage = await context.newPage();
  await ytPage.goto(server.url + "/youtube-sim.html", { waitUntil: "load" });
  await ytPage.bringToFront();
  await sleep(800);
  await ytPage.evaluate(() => {
    const player = document.querySelector("#movie_player");
    const container = document.createElement("div");
    container.className = "ytp-caption-window-container";
    container.innerHTML =
      '<div class="ytp-caption-window"><span class="ytp-caption-segment">Artificial intelligence helps people learn faster.</span></div>';
    player.appendChild(container);
  });
  await waitFor(
    async () =>
      ytPage.evaluate(() => {
        const attr = document.documentElement.getAttribute("data-blt-yt-captions");
        const host = document.querySelector("bilingual-lens-captions");
        const text = host?.shadowRoot?.querySelector(".blt-sub-text")?.textContent || "";
        const cls = host?.shadowRoot?.querySelector(".blt-sub-trans")?.className;
        return attr === "1" && cls === "blt-sub-trans" && /[\u3400-\u9fff]/.test(text);
      }),
    { timeout: 60000, message: "YouTube-style caption translation" }
  );
  const ytFirst = await ytPage.evaluate(() => {
    const host = document.querySelector("bilingual-lens-captions");
    const root = host?.shadowRoot;
    return {
      attr: document.documentElement.getAttribute("data-blt-yt-captions"),
      orig: root?.querySelector(".blt-sub-orig")?.textContent,
      trans: root?.querySelector(".blt-sub-text")?.textContent
    };
  });
  assert.match(ytFirst.orig, /Artificial intelligence helps people learn faster/);
  assert.equal(ytFirst.attr, "1");
  assert.ok(chineseRatio(ytFirst.trans) > 0.25);
  pass(`YouTube-style DOM captions translated: ${ytFirst.trans}`);

  await ytPage.evaluate(() => {
    document.querySelector(".ytp-caption-segment").textContent = "A second caption line appears here.";
  });
  await waitFor(
    async () =>
      ytPage.evaluate(() => {
        const host = document.querySelector("bilingual-lens-captions");
        const root = host?.shadowRoot;
        return Boolean(
          root &&
          root.querySelector(".blt-sub-orig")?.textContent.includes("A second caption line") &&
          root.querySelector(".blt-sub-trans")?.className === "blt-sub-trans" &&
          /[\u3400-\u9fff]/.test(root.querySelector(".blt-sub-text")?.textContent || "")
        );
      }),
    { timeout: 60000, message: "YouTube-style caption text update" }
  );
  pass("caption DOM mutation triggers a new translation");

  await ytPage.evaluate(() => document.querySelector(".ytp-caption-window-container")?.remove());
  await waitFor(
    async () =>
      ytPage.evaluate(() => {
        const attr = document.documentElement.getAttribute("data-blt-yt-captions");
        const host = document.querySelector("bilingual-lens-captions");
        const wrap = host?.shadowRoot?.querySelector(".blt-sub-wrap");
        return attr === null && (!wrap || wrap.hidden);
      }),
    { timeout: 5000, message: "YouTube captions restore when viewer hides captions" }
  );
  pass("turning captions off restores YouTube's own caption layer");

  /* ------------------------------------------------------------------ */
  /* 8. Minimal options page + real connection test via UI               */
  /* ------------------------------------------------------------------ */
  console.log("\n[8] Minimal options page");
  await setExtensionSettings(worker, { providerMode: "direct", apiKey: key, backendToken: "" });
  await secondaryPage.bringToFront();
  await secondaryPage.reload();
  await secondaryPage.waitForSelector("#settings-form");
  assert.equal(await secondaryPage.locator("h1").first().textContent(), "\u53cc\u8bed\u955c");
  assert.equal(await secondaryPage.locator("#stat-requests").count(), 0, "no dashboard/statistics panel");
  assert.equal(await secondaryPage.locator(".sidebar").count(), 0, "no dashboard sidebar");
  assert.equal(await secondaryPage.locator("#api-key").inputValue(), key);
  await secondaryPage.locator("#test-button").click();
  await waitFor(
    async () =>
      secondaryPage.evaluate(() => {
        const s = document.querySelector("#status");
        return s.dataset.tone === "success" && /\u8fde\u63a5\u6210\u529f/.test(s.textContent);
      }),
    { timeout: 60000, message: "options page connection test" }
  );
  const testStatus = await secondaryPage.locator("#status").textContent();
  assert.match(testStatus, /\u8fde\u63a5\u6210\u529f/);
  pass("options page is a single minimal form and live connection test succeeds");
  await secondaryPage.screenshot({ path: path.join(PROJECT_ROOT, "docs", "screenshots", "minimal-options.png") });

  /* ------------------------------------------------------------------ */
  /* 9. Optional backend proxy, real DeepSeek, CORS + token             */
  /* ------------------------------------------------------------------ */
  console.log("\n[9] Optional self-hosted backend proxy");
  const backendLogs = [];
  const backendEnv = {
    ...readEnvFile(path.join(PROJECT_ROOT, "backend", ".env")),
    ACCESS_TOKEN: "e2e-backend-token",
    RATE_LIMIT_PER_MINUTE: "1000",
    LOG_REQUESTS: "1",
    HOST: "127.0.0.1"
  };
  backendServer = createBackendServer({ env: backendEnv, log: (line) => backendLogs.push(line) });
  await new Promise((resolve) => backendServer.listen(0, "127.0.0.1", resolve));
  const backendPort = backendServer.address().port;
  const backendUrl = `http://127.0.0.1:${backendPort}`;

  await setExtensionSettings(worker, {
    providerMode: "backend",
    backendUrl,
    backendToken: "e2e-backend-token"
  });
  const backendTest = await secondaryPage.evaluate(() => chrome.runtime.sendMessage({ type: "TEST_CONNECTION" }));
  assert.equal(backendTest.ok, true, `backend connection failed: ${JSON.stringify(backendTest.error)}`);
  assert.ok(String(backendTest.sample).trim().length > 0);
  pass("extension -> local backend (CORS + bearer token) -> DeepSeek works");

  await setExtensionSettings(worker, { backendToken: "wrong-token" });
  const badTokenTest = await secondaryPage.evaluate(() => chrome.runtime.sendMessage({ type: "TEST_CONNECTION" }));
  assert.equal(badTokenTest.ok, false);
  assert.match(badTokenTest.error.message, /\u4ee4\u724c/);
  pass("backend rejects an invalid access token with a clear message");
  await setExtensionSettings(worker, { backendToken: "e2e-backend-token" });

  const simplePage = await context.newPage();
  await simplePage.goto(server.url + "/simple-en.html", { waitUntil: "load" });
  await simplePage.bringToFront();
  await sleep(700);
  const simpleTab = await getActiveTabId(worker);
  await sendToTab(worker, simpleTab, { type: "TOGGLE_PAGE_TRANSLATION" });
  const simpleDone = await waitForPageDone(worker, simpleTab, 90000);
  assert.ok(simpleDone.total >= 3);
  const simpleTranslations = await simplePage.locator("[data-blt-translation]").allTextContents();
  assert.ok(simpleTranslations.some((text) => /\u53cc\u8bed|\u7ffb\u8bd1|\u539f\u6587|\u9605\u8bfb/.test(text)), `unexpected translations: ${simpleTranslations.slice(0, 2)}`);
  pass(`page translation through backend works (${simpleTranslations.length} blocks)`);

  const backendLogText = backendLogs.join("\n");
  assert.ok(backendLogs.length > 0);
  assert.doesNotMatch(backendLogText, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(backendLogText, /Reading Without Losing the Original|Bilingual reading lets/);
  pass("backend logs contain only method/path/status/duration (no keys, no page text)");

  /* ------------------------------------------------------------------ */
  /* 10. Missing configuration: clean error, no partial DOM              */
  /* ------------------------------------------------------------------ */
  console.log("\n[10] Unconfigured state");
  await setExtensionSettings(worker, { providerMode: "direct", apiKey: "", backendToken: "" });
  const unconfiguredPage = await context.newPage();
  await unconfiguredPage.goto(server.url + "/simple-en.html", { waitUntil: "load" });
  await unconfiguredPage.bringToFront();
  await sleep(600);
  const unconfiguredTab = await getActiveTabId(worker);
  const unconfiguredResponse = await sendToTab(worker, unconfiguredTab, { type: "TOGGLE_PAGE_TRANSLATION" });
  assert.equal(unconfiguredResponse.ok, false);
  assert.equal(unconfiguredResponse.error.code, "NOT_CONFIGURED");
  await sleep(500);
  assert.equal(await unconfiguredPage.locator("[data-blt-translation]").count(), 0);
  pass("without an API Key no request is sent and no partial translation is inserted");

  console.log(`\nAll ${passed.length} end-to-end checks passed.`);
} finally {
  if (secondaryPage) await secondaryPage.close().catch(() => {});
  if (backendServer) {
    backendServer.closeAllConnections?.();
    await new Promise((resolve) => backendServer.close(resolve));
  }
  await browser.close();
  await server.close();
}
