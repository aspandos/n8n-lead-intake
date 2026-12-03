// Screenshots of the verify page (/overeni) from a running preview (server/overeni/preview.py), at desktop and phone
// width, with every receipts day opened. With --tamper it also runs the page's tamper test on one receipt and shoots
// that box.
//   node scripts/shoot-overeni.mjs --chrome <chrome.exe> --url http://127.0.0.1:8098/overeni --out <dir> [--name x]
//        [--tamper <receipt index, 0-based>] [--field priority|category]
// Writes <name>-<width>.png (the full page), <name>-summary|days|journal-section|receipts-<width>.png (the parts) for
// 1440 and 390 and, with --tamper, <name>-tamper-before|tamper|tamper-details-<width>.png (before the change, after
// it, and after it with "Technické podrobnosti" open).
// GET only: the page itself never posts anything.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const chrome = arg("chrome");
const url = arg("url", "http://127.0.0.1:8098/overeni");
const out = arg("out");
const name = arg("name", "overeni");
const tamper = arg("tamper");
const field = arg("field", "priority");
if (!chrome || !out) {
  console.error("usage: node scripts/shoot-overeni.mjs --chrome <chrome.exe> --url <url> --out <dir> [--name x] [--tamper k]");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const errors = [];
try {
  for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]]) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
    page.on("pageerror", (e) => errors.push(`${w}: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error") errors.push(`${w}: ${m.text()}`); });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector(".verdict, #summary .bad", { timeout: 15000 });
    await page.evaluate(() => document.querySelectorAll("#receipts details").forEach((d) => { d.open = true; }));
    await page.screenshot({ path: join(out, `${name}-${w}.png`), fullPage: true });
    // The parts on their own too: a full phone page is too tall to read at a glance.
    for (const id of ["summary", "days", "journal-section", "receipts", "witness"]) {
      const part = await page.$(`#${id}:not([hidden])`);
      if (part) await part.screenshot({ path: join(out, `${name}-${id}-${w}.png`) });
    }
    if (tamper !== null) {
      const box = await page.$("#tamper");
      await box.screenshot({ path: join(out, `${name}-tamper-before-${w}.png`) });
      await page.selectOption("#t-receipt", String(tamper));
      await page.selectOption("#t-field", field);
      await page.click("#t-change");
      await page.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 15000 });
      await box.screenshot({ path: join(out, `${name}-tamper-${w}.png`) });
      // The numbers are folded under "Technické podrobnosti": one more shot with them open.
      await page.evaluate(() => { const d = document.querySelector("#t-result .t-details"); if (d) d.open = true; });
      await box.screenshot({ path: join(out, `${name}-tamper-details-${w}.png`) });
      const chips = await page.$$eval("#t-result .chain > li", (lis) => lis.map((l) => `${l.className.replace("chip ", "")}: ${l.textContent.replace(/\s+/g, " ")}`));
      const rows = await page.$$eval("#t-result tbody tr", (trs) => trs.map((t) => `${t.className}: ${t.querySelector(".status")?.textContent ?? ""}`));
      const live = await page.$eval("#t-live", (p) => p.textContent);
      console.log(`${w} tamper chips:\n  ${chips.join("\n  ")}\n${w} tamper rows:\n  ${rows.join("\n  ")}\n${w} live: ${live}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(`page errors:\n  ${errors.join("\n  ")}`);
  process.exit(1);
}
console.log(`ok: ${out}`);
