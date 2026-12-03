// Screenshots of the verify page's parts (/overeni) after the plain-words pass of 4 Nov 2026, from the variant data
// that test/overeni-variants.mjs writes (run it first): the summary, the days table, one day's receipts, the tamper
// result after a change and the server's journal, at 390x844 (phone) and 1440x900 (desktop).
//   node test/shoot-plain.mjs --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"
//        [--variants test/out/overeni/variants] [--out test/out/overeni/plain] [--port 8160]
// Writes <out>/<shot>-390.png and -1440.png and prints each part's text, so the wording can be read without the PNGs.
// GET only: the page itself never posts anything.
import { existsSync, mkdirSync } from "node:fs";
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
const variants = resolve(ROOT, arg("variants", "test/out/overeni/variants"));
const out = resolve(ROOT, arg("out", "test/out/overeni/plain"));
let port = Number(arg("port", "8160"));
if (!chrome) {
  console.error("usage: node test/shoot-plain.mjs --chrome <chrome.exe> [--variants dir] [--out dir] [--port n]");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const D4 = "2026-11-04";
// [file name, variant, selector, what to do before the shot]
const SHOTS = [
  ["summary-lime", "lime", "#summary"],
  ["summary-broken", "broken", "#summary"],
  ["days-broken", "broken", "#days"],
  ["receipts-lime", "lime", `#r-${D4}`, (p) => p.evaluate((id) => { document.getElementById(id).open = true; }, `r-${D4}`)],
  ["receipts-broken", "broken", `#r-${D4}`, (p) => p.evaluate((id) => { document.getElementById(id).open = true; }, `r-${D4}`)],
  ["tamper-lime", "lime", "#tamper", async (p) => {
    await p.selectOption("#t-receipt", "3");
    await p.selectOption("#t-field", "priority");
    await p.click("#t-change");
    await p.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 10000 });
  }],
  ["tamper-base", "base", "#tamper", async (p) => {
    await p.selectOption("#t-receipt", "3");
    await p.click("#t-change");
    await p.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 10000 });
  }],
  ["journal-log", "log", "#journal-section"],
  // The collapsed "Technické podrobnosti" boxes, opened: the hashes and block numbers the main lines leave out.
  ["summary-tech-lime", "lime", "#summary", (p) => p.evaluate(() => { document.querySelector("#summary details.tech").open = true; })],
  ["days-tech-lime", "lime", "#days > details.tech", (p) => p.evaluate(() => { document.querySelector("#days > details.tech").open = true; })],
  ["tamper-tech-lime", "lime", "#t-result .t-details", async (p) => {
    await p.selectOption("#t-receipt", "3");
    await p.click("#t-change");
    await p.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 10000 });
    await p.evaluate(() => { document.querySelector("#t-result .t-details").open = true; });
  }],
];

async function serve(dir) {
  const p = port++;
  const child = spawn("python", ["-X", "utf8", join(ROOT, "server/overeni/preview.py"), "--data", dir, "--port", String(p)], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/overeni`);
      if (r.status === 200) return { child, url: `http://127.0.0.1:${p}/overeni` };
    } catch {
      // not up yet
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  child.kill();
  throw new Error(`preview on ${p} did not start: ${err.slice(-500)}`);
}

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const errors = [];
const servers = new Map();
try {
  for (const [name, variant, selector, before] of SHOTS) {
    const dir = join(variants, variant, "data");
    if (!existsSync(join(dir, "index.json"))) throw new Error(`${dir} is missing: run test/overeni-variants.mjs first`);
    if (!servers.has(variant)) servers.set(variant, await serve(dir));
    const { url } = servers.get(variant);
    for (const [w, h, mobile] of [[390, 844, true], [1440, 900, false]]) {
      const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      page.on("pageerror", (e) => errors.push(`${name} ${w}: ${e.message}`));
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector("#summary .verdict, #summary .bad", { timeout: 15000 });
      if (before) await before(page);
      const part = await page.$(selector);
      await part.screenshot({ path: join(out, `${name}-${w}.png`) });
      if (w === 1440) console.log(`--- ${name}\n${(await part.innerText()).replace(/\n{2,}/g, "\n")}\n`);
      await page.close();
    }
  }
} finally {
  await browser.close();
  for (const { child } of servers.values()) child.kill();
}
if (errors.length) {
  console.error(`page errors:\n  ${errors.join("\n  ")}`);
  process.exit(1);
}
console.log(`ok: ${out}`);
