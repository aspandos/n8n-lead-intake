// The Czech / English switch of the demo's own pages (server/www/lang.js and its conventions, given in that file's
// header): every page in both languages and without JavaScript, at 1440 and 390 px, served by server/overeni/preview.py
// (the real nginx headers, so the CSP and Trusted Types apply). Checks per page:
// - the language: ?lang=cs and ?lang=en, and without ?lang the browser's language (cs, sk: Czech; en, de: English);
// - no visible text of the other language, and no visible words outside a lang="cs" / lang="en" element (the switch
//   and data-lang-keep elements excepted; numbers, dates, hashes and the names listed in SAME are fine);
// - the title and the swapped attributes (data-en-aria-label and the like) in the chosen language;
// - links to the site's own pages carry ?lang=<chosen>;
// - a click on the other language switches in place (no reload) and, on the site's own pages, puts ?lang= in the
//   address (the error pages leave it: nginx shows them at the n8n form's addresses); on /overeni also
//   after the forgery test and "remember", and after "forget";
// - no Czech-format date ("4. 11. 2026") in the English view;
// - without JavaScript: no switch, both languages shown;
// - no script or CSP error, no sideways scroll at 390 px.
// GET only; nothing is submitted.
//   node test/lang-switch.mjs --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"
//        [--data test/out/overeni/integration/data] [--port 8150] [--only index,soukromi] [--shots <dir>]
// --only takes page names (index, soukromi, overeni, offline, busy), not paths: Git Bash rewrites an argument that
// starts with "/". Exits 1 when a check fails. --shots writes <dir>/<page>-<cs|en|nojs>-<1440|390>.png (full pages).
// --url https://demo.aspandos.com checks the live site instead (no preview; the two error pages are skipped, nginx
// serves them only as error answers). Add --pause 10000 there: one /overeni load is about 19 requests, and nginx allows
// 120 a minute per address before it answers busy.html.
import { mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const chrome = arg("chrome");
const data = resolve(ROOT, arg("data", "test/out/overeni/integration/data"));
const port = Number(arg("port", "8150"));
const shots = arg("shots") ? resolve(arg("shots")) : null;
const live = arg("url") ? arg("url").replace(/\/+$/, "") : null;
const pause = Number(arg("pause", "0"));
if (!chrome) {
  console.error("usage: node test/lang-switch.mjs --chrome <chrome.exe> [--data dir] [--port 8150] [--only index,soukromi] [--shots dir]");
  process.exit(2);
}
if (shots) mkdirSync(shots, { recursive: true });

// The pages, and what each one needs before it can be checked (the verify page renders most of its text).
const PAGES = [
  { path: "/", name: "index" },
  { path: "/soukromi", name: "soukromi" },
  { path: "/overeni", name: "overeni", ready: "#summary .verdict, #summary .bad" },
  { path: "/offline.html", name: "offline", internal: true },
  { path: "/busy.html", name: "busy", internal: true },
];
const only = arg("only") ? arg("only").split(",") : null;
const WIDTHS = [
  { width: 1440, height: 900, phone: false },
  { width: 390, height: 844, phone: true },
];

async function serve() {
  const child = spawn("python", ["-X", "utf8", join(ROOT, "server/overeni/preview.py"), "--data", data, "--port", String(port)], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).status === 200) return child;
    } catch {
      // not up yet
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  child.kill();
  throw new Error(`preview on ${port} did not start: ${err.slice(-500)}`);
}

// What the page shows: visible text grouped by the nearest lang="..." element inside <body>.
function scan() {
  const visible = (el) => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === "none" || s.visibility === "hidden") return false;
    }
    return el.getClientRects().length > 0;
  };
  // Words a reader would read; numbers, dates, times, hashes, IDs, arrows and punctuation are the same in both
  // languages, and so are these names and loanwords (a text made only of them may stand unmarked).
  const SAME = /\b(?:n8n|Claude|Anthropic|Bitcoin|OpenTimestamps|Google|Sheets|ARES|SHA-256|JSON|index\.json|UTC|Spam|Portfolio|Cookies)\b/g;
  const PUNCT = /^[\s\d.,:;/()\-–+#%·•|×=≠<>"'„“”‚‘’…⋯←→↗↓↑✓✗○●◐!?]*$/;
  // Hashes and check codes, whole or shortened to six characters and "…".
  const isNeutral = (t) => PUNCT.test(t.replace(SAME, "").replace(/\b[0-9a-f]{6,}\b/gi, ""));
  const out = { cs: [], en: [], none: [], keep: [] };
  // Czech-format dates ("4. 11. 2026"), which the English view must not show (it writes 2026-11-04).
  const czDates = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const el = n.parentElement;
    if (!el || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(el.tagName) || !visible(el)) continue;
    if (/\b\d{1,2}\. \d{1,2}\. \d{4}\b/.test(text) && !el.closest("[data-lang-keep]")) czDates.push(text.slice(0, 80));
    if (isNeutral(text)) continue;
    if (el.closest(".lang-switch")) continue;
    if (el.closest("[data-lang-keep]")) { out.keep.push(text); continue; }
    const marked = el.closest("body [lang]");
    const lang = marked ? marked.getAttribute("lang").slice(0, 2) : "none";
    (out[lang] || out.none).push(text.slice(0, 80));
  }
  const sw = document.querySelector(".lang-switch");
  return {
    out,
    czDates,
    dataLang: document.documentElement.dataset.lang || null,
    htmlLang: document.documentElement.lang,
    title: document.title,
    titles: { cs: document.documentElement.dataset.titleCs || null, en: document.documentElement.dataset.titleEn || null },
    switchShown: !!sw && visible(sw),
    current: [...document.querySelectorAll(".lang-switch a[hreflang]")].map((a) => `${a.hreflang}=${a.getAttribute("aria-current")}`),
    path: location.pathname,
    here: location.pathname + location.search + location.hash,
    switchHrefs: [...document.querySelectorAll(".lang-switch a[hreflang]")].map((a) => [a.hreflang, a.getAttribute("href")]),
    links: [...document.querySelectorAll("a[href]")].filter((a) => !a.closest(".lang-switch")).map((a) => a.getAttribute("href")),
    attrs: [...document.querySelectorAll("[data-en-aria-label], [data-en-title], [data-en-placeholder]")].flatMap((el) =>
      ["aria-label", "title", "placeholder"].filter((name) => el.hasAttribute(`data-en-${name}`)).map((name) => ({
        name, value: el.getAttribute(name), en: el.getAttribute(`data-en-${name}`), cs: el.getAttribute(`data-cs-${name}`),
      }))),
    wide: document.documentElement.scrollWidth > window.innerWidth + 1,
  };
}

const OWN = /^\/(?:soukromi|overeni)?(?:[?#]|$)/;
const short = (list) => list.slice(0, 4).map((t) => `"${t}"`).join(", ") + (list.length > 4 ? ` (+${list.length - 4})` : "");

function checkLanguage(s, lang, fails, where) {
  const other = lang === "cs" ? "en" : "cs";
  if (s.dataLang !== lang) fails.push(`${where}: data-lang is ${s.dataLang}, expected ${lang}`);
  if (s.htmlLang !== lang) fails.push(`${where}: <html lang> is ${s.htmlLang}`);
  if (!s.switchShown) fails.push(`${where}: the switch is not shown`);
  if (!s.current.includes(`${lang}=true`) || !s.current.includes(`${other}=false`)) fails.push(`${where}: aria-current ${s.current.join(" ")}`);
  if (s.out[other].length) fails.push(`${where}: ${s.out[other].length} visible ${other} text(s): ${short(s.out[other])}`);
  if (s.out.none.length) fails.push(`${where}: ${s.out.none.length} visible unmarked text(s): ${short(s.out.none)}`);
  if (!s.out[lang].length) fails.push(`${where}: no ${lang} text shown`);
  if (lang === "en" && s.czDates.length) fails.push(`${where}: ${s.czDates.length} Czech-format date(s): ${short(s.czDates)}`);
  if (s.titles[lang] && s.title !== s.titles[lang]) fails.push(`${where}: title "${s.title}"`);
  if (!s.titles.cs || !s.titles.en) fails.push(`${where}: <html> lacks data-title-cs / data-title-en`);
  for (const a of s.attrs) {
    const want = lang === "en" ? a.en : (a.cs ?? a.value);
    if (a.value !== want) fails.push(`${where}: ${a.name}="${a.value}", expected "${want}"`);
  }
  // The switch links: this very address in their own language on the site's pages, the address unchanged elsewhere.
  for (const [hl, href] of s.switchHrefs) {
    const u = new URL(href, "http://x");
    const ok = OWN.test(s.path) ? u.pathname === s.path && u.searchParams.get("lang") === hl : href === s.here;
    if (!ok) fails.push(`${where}: switch link ${hl} points at ${href}`);
  }
  for (const href of s.links) {
    if (!OWN.test(href)) continue;
    const q = new URL(href, "http://x").searchParams.get("lang");
    if (q !== lang) fails.push(`${where}: link ${href} lacks ?lang=${lang}`);
  }
}

const server = live ? null : await serve();
const origin = live || `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: chrome, headless: true });
let failed = 0;
try {
  for (const p of PAGES) {
    if (only && !only.includes(p.name)) continue;
    if (live && p.internal) continue;
    const fails = [];
    const errors = [];
    const url = (q = "") => `${origin}${p.path}${q}`;
    const open = async (ctxOpts, q, label) => {
      if (pause) await new Promise((ok) => setTimeout(ok, pause));
      const context = await browser.newContext(ctxOpts);
      // Nothing but this site: a robot must never follow mailto:, tel: or another site's link.
      await context.route((u) => !u.href.startsWith(origin), (route) => route.abort());
      const page = await context.newPage();
      page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("404")) errors.push(`${label}: ${m.text()}`); });
      await page.goto(url(q), { waitUntil: "networkidle" });
      if (p.ready && ctxOpts.javaScriptEnabled !== false) await page.waitForSelector(p.ready, { timeout: 15000 });
      return { context, page };
    };
    try {
      for (const w of WIDTHS) {
        const base = { viewport: { width: w.width, height: w.height }, ...(w.phone ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
        for (const lang of ["cs", "en"]) {
          const where = `${lang} ${w.width}`;
          const { context, page } = await open({ ...base, locale: lang === "cs" ? "en-US" : "cs-CZ" }, `?lang=${lang}`, where);
          const s = await page.evaluate(scan);
          checkLanguage(s, lang, fails, where);
          if (w.phone && s.wide) fails.push(`${where}: sideways scroll`);
          if (shots) await page.screenshot({ path: join(shots, `${p.name}-${lang}-${w.width}.png`), fullPage: true });
          // The verify page's text drawn later: the forgery test's result and the browser memory, every box open.
          const dynamic = p.name === "overeni";
          if (dynamic) {
            await page.selectOption("#t-field", "priority");
            await page.click("#t-change");
            await page.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 10000 });
            await page.click("#w-remember");
            await page.waitForSelector("#w-forget", { timeout: 10000 });
            await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
            checkLanguage(await page.evaluate(scan), lang, fails, `${where} (forgery test, memory)`);
          }
          // The switch: in place, no reload, ?lang= in the address, links follow.
          const other = lang === "cs" ? "en" : "cs";
          await page.evaluate(() => { window.__noReload = true; });
          await page.click(`.lang-switch a[hreflang="${other}"]`);
          if (p.ready) await page.waitForSelector(p.ready, { timeout: 15000 });
          const after = await page.evaluate(scan);
          const kept = await page.evaluate(() => window.__noReload === true);
          if (!kept) fails.push(`${where}: the switch reloaded the page`);
          // The site's own pages put ?lang= into the address; the error pages (shown at n8n's addresses) leave it.
          const own = OWN.test(new URL(url()).pathname);
          const gotLang = new URL(page.url()).searchParams.get("lang");
          if (own ? gotLang !== other : gotLang !== lang) fails.push(`${where}: after the click the address is ${page.url()}`);
          checkLanguage(after, other, fails, `${where} → ${other}`);
          if (dynamic) {
            await page.click("#w-forget");
            await page.waitForSelector("#w-remember", { timeout: 10000 });
            checkLanguage(await page.evaluate(scan), other, fails, `${where} → ${other}, memory forgotten`);
          }
          await context.close();
        }
        // No ?lang: the browser's first language decides.
        for (const [locale, lang] of [["cs-CZ", "cs"], ["sk-SK", "cs"], ["en-GB", "en"], ["de-DE", "en"]]) {
          if (w.phone && locale !== "cs-CZ" && locale !== "en-GB") continue;
          const { context, page } = await open({ ...base, locale }, "", `${locale} ${w.width}`);
          const got = await page.evaluate(() => document.documentElement.dataset.lang || null);
          if (got !== lang) fails.push(`${locale} ${w.width}: no ?lang gave ${got}, expected ${lang}`);
          await context.close();
        }
        // Without JavaScript: both languages, no switch.
        {
          const where = `nojs ${w.width}`;
          const { context, page } = await open({ ...base, javaScriptEnabled: false }, "", where);
          const s = await page.evaluate(scan).catch(() => null);
          if (s === null) {
            // page.evaluate still works with javaScriptEnabled false (it runs in an isolated world).
            fails.push(`${where}: could not read the page`);
          } else {
            if (s.switchShown) fails.push(`${where}: the switch is shown without JavaScript`);
            if (!s.out.cs.length || !s.out.en.length) fails.push(`${where}: expected both languages, got cs ${s.out.cs.length} / en ${s.out.en.length}`);
            if (w.phone && s.wide) fails.push(`${where}: sideways scroll`);
          }
          if (shots) await page.screenshot({ path: join(shots, `${p.name}-nojs-${w.width}.png`), fullPage: true });
          await context.close();
        }
      }
    } catch (e) {
      fails.push(`error: ${e.message.split("\n")[0]}`);
    }
    for (const e of errors) fails.push(`page error: ${e}`);
    if (fails.length) failed += 1;
    console.log(`${fails.length ? "FAIL" : "ok  "} ${p.path}${fails.map((x) => `\n       - ${x}`).join("")}`);
  }
} finally {
  await browser.close();
  if (server) server.kill();
}
console.log(failed ? `${failed} page(s) failed` : "all pages ok");
process.exit(failed ? 1 : 0);
