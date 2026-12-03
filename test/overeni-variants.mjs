// The verify page (/overeni) against altered copies of a real local seal: every state agreed with the owner on
// 4 Nov 2026 and every page finding of that day's review. Each variant is built from one seal (by default the
// integration run's data), served by server/overeni/preview.py (the real nginx headers, so the CSP and Trusted Types
// apply) and checked in headless Chrome: row colours and their words, the summary, the tamper test, the server's
// journal, this browser's memory of the roots and the result page's #u- links. GET only; the page posts nothing.
//   node test/overeni-variants.mjs --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"
//        [--data test/out/overeni/integration/data] [--out test/out/overeni/variants] [--port 8120]
//        [--only base,lime,...] [--shots]
// Exits 1 when a check fails. --shots also writes <out>/<variant>-1440.png and -390.png (full pages).
// The seal needs receipts on its middle day: 2026-11-03 (none), 2026-11-04 (7 receipts), 2026-11-05 (none), as
// test/seal-local.js makes them.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import * as core from "../server/www/overeni-core.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const chrome = arg("chrome");
const base = resolve(ROOT, arg("data", "test/out/overeni/integration/data"));
const out = resolve(ROOT, arg("out", "test/out/overeni/variants"));
const port0 = Number(arg("port", "8120"));
const only = arg("only") ? arg("only").split(",") : null;
const shots = process.argv.includes("--shots");
if (!chrome) {
  console.error("usage: node test/overeni-variants.mjs --chrome <chrome.exe> [--data dir] [--out dir] [--only a,b] [--shots]");
  process.exit(2);
}

const D3 = "2026-11-03";
const D4 = "2026-11-04";
const D5 = "2026-11-05";
const ANCHOR = { state: "bitcoin", stamped: "2026-11-04T14:47:03Z", block: 921337, block_time: "2026-11-04T03:12:00Z", checked: true };
const flip = (p) => (p === "vysoka" ? "nizka" : "vysoka");

// ----- the data of one variant

function load() {
  const index = JSON.parse(readFileSync(join(base, "index.json"), "utf8"));
  const files = {};
  for (const e of index.days) {
    const name = e.files && e.files.receipts;
    if (name) files[e.day.date] = JSON.parse(readFileSync(join(base, name), "utf8"));
  }
  return { index, files, text: {}, drop: new Set(), entry: (date) => index.days.find((e) => e.day.date === date) };
}

/** Recomputes every entry hash, head, prev_root and root from the first day on (after a change to the days). */
async function reseal(ctx) {
  let prev = core.ZERO;
  for (const e of ctx.index.days) {
    const d = e.day;
    d.prev_root = prev;
    const f = ctx.files[d.date];
    if (f) {
      f.prev_root = prev;
      if (f.dropped === 0) f.start_hash = prev;
      let h = f.start_hash;
      for (const it of f.receipts) {
        h = await core.entryHash(h, it.receipt);
        it.entry_hash = h;
      }
      d.head = h;
    } else if (d.count === 0) d.head = prev;
    d.root = await core.rootOfHeader(core.headerOf(d));
    prev = d.root;
  }
}

function write(ctx, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const e of ctx.index.days) {
    const d = e.day;
    const dayName = `day-${d.date}.json`;
    if (!ctx.drop.has(dayName)) writeFileSync(join(dir, dayName), Object.hasOwn(ctx.text, d.date) ? ctx.text[d.date] : core.dayFileText(d));
    const ots = join(base, `${dayName}.ots`);
    if (existsSync(ots)) cpSync(ots, join(dir, `${dayName}.ots`));
    const f = ctx.files[d.date];
    const rname = `receipts-${d.date}.json`;
    if (f !== undefined && !ctx.drop.has(rname)) writeFileSync(join(dir, rname), `${JSON.stringify(f, null, 2)}\n`);
  }
  // Changes that only index.json gets (values the day files could not be written from, such as a null).
  if (ctx.patchIndex) ctx.patchIndex(ctx.index);
  writeFileSync(join(dir, "index.json"), `${JSON.stringify(ctx.index, null, 2)}\n`);
}

const anchorDays = (ctx, dates) => { for (const d of dates) ctx.entry(d).anchor = { ...ANCHOR }; };
/** Reseals one day only (its receipts, head and root); the later days then no longer follow it. */
async function resealDay(ctx, date) {
  const d = ctx.entry(date).day;
  const f = ctx.files[date];
  let h = f.start_hash;
  for (const it of f.receipts) { h = await core.entryHash(h, it.receipt); it.entry_hash = h; }
  d.head = h;
  d.root = await core.rootOfHeader(core.headerOf(d));
}

// ----- what the page shows

async function seen(page) {
  return page.evaluate(() => {
    const rows = (sel) => [...document.querySelectorAll(sel)].map((t) => ({ cls: t.className, text: t.textContent.replace(/\s+/g, " ") }));
    const txt = (sel) => [...document.querySelectorAll(sel)].map((n) => n.textContent.replace(/\s+/g, " ")).join(" | ");
    const out = { receipts: {}, days: {} };
    for (const d of document.querySelectorAll("#receipts details")) out.receipts[d.id.slice(2)] = { rows: rows(`#${d.id} tbody tr`), text: d.textContent.replace(/\s+/g, " ") };
    for (const t of document.querySelectorAll("#days tr[id]")) out.days[t.id.slice(2)] = { cls: t.className, text: t.textContent.replace(/\s+/g, " ") };
    out.summary = txt("#summary .verdict");
    out.verdictClasses = [...document.querySelectorAll("#summary .verdict")].map((p) => p.className);
    out.notices = txt("#notices p");
    out.olderOpen = [...document.querySelectorAll("#days details")].map((d) => ({ open: d.open, text: d.querySelector("summary").textContent.replace(/\s+/g, " ") }));
    out.tamper = txt("#tamper > .banner, #tamper > p.muted");
    out.journal = { hidden: document.getElementById("journal-section").hidden, open: !!document.querySelector("#journal details[open]"), rows: rows("#journal tbody tr") };
    out.witness = txt("#witness p");
    out.witnessButtons = [...document.querySelectorAll("#witness button")].map((b) => b.id);
    out.hits = [...document.querySelectorAll("tr.hit")].map((t) => t.dataset.key);
    return out;
  });
}

async function tamperRun(page, k, field = "priority") {
  await page.selectOption("#t-receipt", String(k));
  await page.selectOption("#t-field", field);
  await page.click("#t-change");
  await page.waitForSelector("#t-result .t-verdict.t-bad", { timeout: 10000 });
  return page.evaluate(() => ({
    chips: [...document.querySelectorAll("#t-result .chain > li.chip")].map((l) => l.className.replace(/^chip /, "")),
    chipText: [...document.querySelectorAll("#t-result .chain > li.chip")].map((l) => l.textContent.replace(/\s+/g, " ")),
    neq: !!document.querySelector("#t-result .chain > .arrow.neq:nth-last-child(2)"),
    verdict: document.querySelector("#t-result .t-verdict").textContent.replace(/\s+/g, " "),
    // The block number and the hashes live in the collapsed "Technické podrobnosti" box since the plain-words pass.
    details: document.querySelector("#t-result .t-details").textContent.replace(/\s+/g, " "),
    forger: document.querySelector("#t-result .t-forger").className,
    live: document.getElementById("t-live").textContent,
  }));
}

// ----- the variants: build(ctx) changes the data; check(see, page, ctx) returns the failures

const cls = (rows) => rows.map((r) => r.cls).join(",");
const has = (s, part) => typeof s === "string" && s.includes(part);
function expect(fails, ok, what, got) {
  if (!ok) fails.push(`${what}${got === undefined ? "" : ` (got: ${typeof got === "string" ? got.slice(0, 300) : JSON.stringify(got).slice(0, 300)})`}`);
}
const rowsOf = (s, date) => (s.receipts[date] ? s.receipts[date].rows : []);

const VARIANTS = [
  {
    name: "base", note: "pending everywhere: violet",
    check: async (s, page, f) => {
      expect(f, cls(rowsOf(s, D4)) === Array(7).fill("st-wait").join(","), "D4 receipts all st-wait", cls(rowsOf(s, D4)));
      expect(f, s.days[D4].cls === "st-wait", "D4 day st-wait", s.days[D4].cls);
      expect(f, s.verdictClasses.join() === "verdict wait", "summary violet", s.verdictClasses);
      expect(f, has(s.tamper, "skutečných účtenkách"), "tamper on the real day", s.tamper);
      expect(f, s.journal.hidden, "journal hidden without a log");
      expect(f, s.witnessButtons.join() === "w-remember", "memory offers to remember", s.witnessButtons);
      const t = await tamperRun(page, 3);
      expect(f, t.chips.join() === "chip-wait,chip-wait,chip-wait,chip-bad,chip-after,chip-after,chip-after,chip-bad chip-day,chip-btc chip-btc-wait" && t.neq, "tamper chips, ≠ before Bitcoin", t.chips);
      expect(f, has(t.verdict, "Podvrh se prozradil") && has(t.verdict, "Změna: účtenka č.") && has(t.verdict, "3 dalších účtenek"), "tamper verdict words", t.verdict);
      // Each link says what it holds; the changed one shows old → new, the moved hashes published → recomputed.
      expect(f, / → /.test(t.chipText[3]) && has(t.chipText[3], "změněná") && (t.chipText[3].match(/…/g) || []).length === 2, "changed chip: old → new value and hash", t.chipText[3]);
      expect(f, (t.chipText[0].match(/…/g) || []).length === 1 && (t.chipText[4].match(/…/g) || []).length === 2, "unchanged chip one hash, later chip two", [t.chipText[0], t.chipText[4]]);
      expect(f, t.forger === "t-forger warn" && has(t.verdict, "zatím na Bitcoin čeká"), "tamper is honest about a waiting day", t.forger);
      expect(f, has(t.live, "Podvrh se prozradil: nesedí 4 kontrolní kódy"), "tamper live line", t.live);
      await page.click("#t-undo");
      const after = await page.evaluate(() => [...document.querySelectorAll("#t-result .chain > li")].map((l) => l.className.replace(/^chip /, "")).join());
      expect(f, !after.includes("neq"), "undo: no ≠ left", after);
      expect(f, !after.includes("bad") && after.includes("chip-btc"), "undo resets the strip", after);
    },
  },
  {
    name: "lime", note: "D3 and D4 anchored and checked: lime; D5 pending",
    build: (c) => anchorDays(c, [D3, D4]),
    check: async (s, page, f, c) => {
      expect(f, cls(rowsOf(s, D4)) === Array(7).fill("st-ok").join(","), "D4 receipts all st-ok", cls(rowsOf(s, D4)));
      expect(f, s.days[D4].cls === "st-ok" && s.days[D5].cls === "st-wait", "D4 lime, D5 violet", [s.days[D4].cls, s.days[D5].cls]);
      const t = await tamperRun(page, 3);
      expect(f, t.chips[0] === "chip-ok" && t.chips.at(-1) === "chip-btc chip-btc-ok" && t.neq, "lime chips and Bitcoin chip", t.chips);
      expect(f, t.forger === "t-forger" && has(t.verdict, "pozdějším datem") && has(t.details, "blok 921337") && !has(t.verdict, "nejde skrýt"), "anchored day: a new seal would get a later block", [t.verdict, t.details]);
      // The result page's link to receipt 4.
      const n = c.files[D4].receipts[3].receipt.n;
      await page.goto(`${page.url().split("#")[0]}#u-${D4}-${n}`);
      await page.waitForFunction(() => document.querySelector("tr.hit"), null, { timeout: 5000 });
      const s2 = await seen(page);
      expect(f, s2.hits.join() === `${D4}-${n}`, "fragment highlights the receipt", s2.hits);
      expect(f, has(s2.notices, "je zvýrazněná níže") && !has(s2.notices, "neprošel kontrolou"), "fragment notice", s2.notices);
    },
  },
  {
    name: "broken", note: "receipt 4 of D4 changed after the seal",
    build: (c) => { anchorDays(c, [D3, D4]); const r = c.files[D4].receipts[3].receipt; r.priority = flip(r.priority); },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === "st-after,st-after,st-after,st-bad,st-after,st-after,st-after", "outline, solid at 4, outline", cls(rows));
      expect(f, rows.slice(0, 3).every((r) => has(r.text, "některá pozdější účtenka tohoto dne nesedí")), "before the break: cannot be confirmed", rows[0] && rows[0].text);
      // Review items I1 and I20: no reassurance before the break, and no lime anchor text on a failing day.
      expect(f, rows.slice(0, 3).every((r) => has(r.text, "Změněná může být i tato účtenka") && !has(r.text, "Vypadá v pořádku")), "before the break: may be the changed one", rows[0] && rows[0].text);
      const limeOnBad = await page.evaluate((id) => !!document.querySelector(`#${id} .ok`), `d-${D4}`);
      expect(f, !limeOnBad, "no lime text on the failing day's row");
      expect(f, has(rows[3].text, "po zapečetění se změnila tato účtenka, nebo některá před ní") && rows.slice(4).every((r) => has(r.text, "Beze změny, ale některá účtenka před ní nesedí")), "break and after", rows[3] && rows[3].text);
      expect(f, s.days[D4].cls === "st-bad" && s.days[D5].cls === "st-wait", "D4 red, D5 violet", [s.days[D4].cls, s.days[D5].cls]);
      expect(f, has(s.tamper, "Ukázková data") && has(s.tamper, "neprošly kontrolou"), "tamper falls back to the sample, says why", s.tamper);
      const t = await tamperRun(page, 0);
      expect(f, t.chips.at(-1) === "chip-btc chip-btc-sample" && t.neq, "sample Bitcoin chip", t.chips);
    },
  },
  {
    name: "forge-prefix", note: "receipt 2 changed and receipts 1-2 recomputed from the start: the prefix must not look verified",
    build: async (c) => {
      anchorDays(c, [D3, D4]);
      const f = c.files[D4];
      f.receipts[1].receipt.priority = flip(f.receipts[1].receipt.priority);
      let h = f.start_hash;
      for (const it of f.receipts.slice(0, 2)) { h = await core.entryHash(h, it.receipt); it.entry_hash = h; }
    },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === "st-after,st-after,st-bad,st-after,st-after,st-after,st-after", "forged prefix outlined, break at 3", cls(rows));
      expect(f, !rows.some((r) => has(r.text, "Ověřeno")), "nothing verified", cls(rows));
    },
  },
  {
    name: "text-diff", note: "the D4 day file differs from the index",
    build: (c) => { c.text[D4] = `${JSON.stringify(c.entry(D4).day, null, 1)}\n`; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === Array(7).fill("st-after").join(",") && rows.every((r) => has(r.text, "její den neprošel kontrolou")), "receipts cannot be confirmed", cls(rows));
      expect(f, has(s.receipts[D4].text, "mezi sebou sedí"), "note: receipts match among themselves", s.receipts[D4].text);
      expect(f, s.days[D4].cls === "st-bad" && has(s.days[D4].text, "denní soubor se liší"), "D4 red: day file differs", s.days[D4].text);
      // One failing day takes the singular (review item I8).
      expect(f, has(s.summary, "Den 4. 11. 2026 neprošel kontrolou") && has(s.summary, "Důvod je v tabulce Dny"), "summary names the day", s.summary);
    },
  },
  {
    name: "nodayfile", note: "the D4 day file does not load: no colour",
    build: (c) => { c.drop.add(`day-${D4}.json`); },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === Array(7).fill("").join(",") && rows.every((r) => has(r.text, "Denní soubor se nepodařilo načíst")), "receipts uncoloured, the day file named", cls(rows));
      expect(f, s.days[D4].cls === "" && has(s.days[D4].text, "Denní soubor se nepodařilo načíst"), "D4 uncoloured", s.days[D4]);
      expect(f, s.verdictClasses.join() === "verdict warn", "summary warns, does not fail", s.verdictClasses);
      expect(f, has(s.tamper, "nepodařilo načíst"), "tamper banner: not loaded", s.tamper);
    },
  },
  {
    name: "mismatch", note: "the server reports D4's stamp does not match its block",
    build: (c) => { c.entry(D4).anchor = { ...ANCHOR, state: "mismatch", checked: false }; },
    check: async (s, page, f) => {
      expect(f, cls(rowsOf(s, D4)) === Array(7).fill("st-after").join(","), "receipts outlined", cls(rowsOf(s, D4)));
      expect(f, s.days[D4].cls === "st-bad", "D4 red", s.days[D4].cls);
      expect(f, has(s.summary, "Razítko dne 4. 11. 2026 nesedí se zápisem v Bitcoinu"), "summary: stamp mismatch", s.summary);
    },
  },
  {
    name: "unchecked", note: "D4 in a block nobody checked yet: violet, not lime",
    build: (c) => { c.entry(D4).anchor = { ...ANCHOR, checked: false }; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === Array(7).fill("st-wait").join(",") && has(rows[0].text, "Zápis dne v Bitcoinu zatím nebyl zkontrolován"), "receipts violet, block unchecked", rows[0] && rows[0].text);
      expect(f, s.days[D4].cls === "st-wait" && has(s.days[D4].text, "zatím nebyl zkontrolován"), "D4 violet", s.days[D4].text);
      // D3 and D5 wait, D4 sits in an unchecked block: 2 waiting, never 3.
      expect(f, has(s.summary, "V Bitcoinu je 1 den, ale jeho zápis zatím nebyl zkontrolován") && has(s.summary, "čekají 2 dny") && !has(s.summary, "čekají 3 dny"), "summary counts the unchecked day apart", s.summary);
      // Days still wait for Bitcoin, so the summary must not call them fine (review item I2).
      expect(f, has(s.summary, "Dokud den není v Bitcoinu, chráněný není") && !has(s.summary, "Zatím v pořádku"), "summary: a waiting day is not protected", s.summary);
      const t = await tamperRun(page, 2);
      expect(f, has(t.verdict, "tento zápis zatím nebyl zkontrolován") && t.chips.at(-1) === "chip-btc chip-btc-wait", "tamper: unchecked block", t.verdict);
    },
  },
  {
    name: "early-trim", note: "two receipts of a young day trimmed",
    build: (c) => { const f = c.files[D4]; f.start_hash = f.receipts[1].entry_hash; f.dropped = 2; f.receipts = f.receipts.slice(2); },
    check: async (s, page, f) => {
      expect(f, cls(rowsOf(s, D4)) === Array(5).fill("st-after").join(","), "5 receipts outlined", cls(rowsOf(s, D4)));
      // "zbylé účtenky se kontrolují" is in the 7-day note for every count (the singular and plural forms differ).
      expect(f, has(s.receipts[D4].text, "zmizely dřív") && !has(s.receipts[D4].text, "zbylé účtenky se kontrolují"), "early note, not the 7-day note", s.receipts[D4].text);
      expect(f, s.days[D4].cls === "st-bad" && !has(s.days[D4].text, "smazané po 7 dnech"), "D4 red, no deleted-after-7-days line", s.days[D4].text);
    },
  },
  {
    name: "early-missing", note: "the receipts file of a young day is gone",
    build: (c) => { c.drop.add(`receipts-${D4}.json`); c.entry(D4).files.receipts = null; },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad", "D4 red", s.days[D4].cls);
      expect(f, s.receipts[D4] && has(s.receipts[D4].text, "zmizely dřív") && s.receipts[D4].rows.length === 0, "receipts section says early", s.receipts[D4]);
    },
  },
  {
    name: "gap-missing", note: "receipt 4 removed from the file",
    build: (c) => { c.files[D4].receipts.splice(3, 1); },
    check: async (s, page, f, c) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === "st-after,st-after,st-after,st-bad,st-after,st-after", "break where the gap is", cls(rows));
      expect(f, has(rows[3].text, "před touto účtenkou chybí č."), "the gap named", rows[3] && rows[3].text);
    },
  },
  {
    name: "gap-invalid", note: "receipt 4 removed on a day with a left-out row",
    build: async (c) => { c.entry(D4).day.invalid = 1; await reseal(c); c.files[D4].receipts.splice(3, 1); },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, rows[3] && has(rows[3].text, "může být mezi nezapočítanými"), "gap may be a left-out row", rows[3] && rows[3].text);
      expect(f, has(s.days[D4].text, "1 účtenka se nezapočítala"), "D4 says one left out", s.days[D4].text);
    },
  },
  {
    name: "invalid-ok", note: "a left-out row and a link to a receipt that is not there",
    build: async (c) => { c.entry(D4).day.invalid = 1; await reseal(c); },
    fragment: `#u-${D4}-99999`,
    check: async (s, page, f) => {
      expect(f, cls(rowsOf(s, D4)) === Array(7).fill("st-wait").join(","), "receipts violet", cls(rowsOf(s, D4)));
      expect(f, has(s.notices, "Účtenka č. 99999 ze dne 4. 11. 2026 tu není.") && has(s.notices, "může to být právě ona"), "not here, maybe left out", s.notices);
    },
  },
  {
    name: "null-item", note: "a receipt replaced by null",
    build: (c) => { c.files[D4].receipts[2] = null; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, rows.length === 7 && rows[2].cls === "st-bad" && has(rows[2].text, "nečekaný tvar nebo hodnota"), "null row red, no crash", rows[2]);
    },
  },
  {
    name: "proto", note: "a category named like an Object.prototype key",
    build: (c) => { c.files[D4].receipts[1].receipt.category = "constructor"; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, rows[1] && rows[1].cls === "st-bad" && has(rows[1].text, "constructor") && has(rows[1].text, "nečekaný tvar nebo hodnota"), "shown as text, red", rows[1]);
    },
  },
  {
    name: "intact-false", note: "the server's tripwire reports D4 changed",
    build: (c) => { c.entry(D4).intact = false; },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad" && has(s.days[D4].text, "server hlásí změnu"), "D4 red: server reports a change", s.days[D4].text);
      expect(f, cls(rowsOf(s, D4)) === Array(7).fill("st-after").join(","), "receipts outlined", cls(rowsOf(s, D4)));
    },
  },
  {
    name: "log", note: "the server's journal",
    build: (c) => {
      const at = (h) => `2026-11-05T0${h}:40:00Z`;
      c.index.log = [
        { at: at(0), code: "sealed", date: D4 }, { at: at(1), code: "stamped", date: D4 }, { at: at(2), code: "anchored", date: D4 },
        { at: at(3), code: "checked", date: D4 }, { at: at(4), code: "ots_replaced", date: D3 }, { at: at(5), code: "receipts_trimmed", date: D3 },
        { at: at(6), code: "day_changed", date: D4 }, { at: at(7), code: "receipts_removed", date: D4 }, { at: at(8), code: "constructor", date: D4 }, null, "x",
      ];
    },
    check: async (s, page, f) => {
      const r = s.journal.rows;
      expect(f, !s.journal.hidden && r.length === 9, "9 journal rows shown", r.length);
      expect(f, s.journal.open, "journal opens when it has a warning");
      expect(f, has(r[0].text, "Nečekaný záznam") && has(r[1].text, "odstraněny dřív"), "newest first, unknown code as text", r.slice(0, 2));
      expect(f, r.filter((x) => x.cls === "st-bad").length === 2, "two red rows", r.map((x) => x.cls));
    },
  },
  {
    name: "witness-ok", note: "the remembered roots match; a new day is added",
    memory: (c) => ({ since: "2026-11-04", roots: { [D3]: c.entry(D3).day.root, [D4]: c.entry(D4).day.root } }),
    check: async (s, page, f, c) => {
      expect(f, has(s.witness, "pamatuje kód u 3 dnů; všechny se shodují") && has(s.witness, "Nově přidáno: 1"), "memory matches, D5 added", s.witness);
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("overeni-roots-v1")));
      expect(f, stored.roots[D5] === c.entry(D5).day.root, "D5 stored", stored);
    },
  },
  {
    name: "witness-changed", note: "a remembered root differs, a remembered day is gone",
    memory: () => ({ since: "2026-11-01", roots: { [D4]: "f".repeat(64), "2026-10-30": "e".repeat(64) } }),
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad" && has(s.days[D4].text, "pamatuje tento prohlížeč"), "D4 red by the memory", s.days[D4].text);
      expect(f, has(s.summary, "pamatuje den 30. 10. 2026, který na serveru chybí"), "summary: remembered day gone", s.summary);
      expect(f, has(s.witness, "liší od kódu") && has(s.witness, "na serveru chybí"), "memory shows both", s.witness);
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("overeni-roots-v1")));
      expect(f, stored.roots[D4] === "f".repeat(64), "a remembered root is never overwritten", stored.roots[D4]);
    },
  },
  {
    name: "witness-click", note: "remember, then forget",
    check: async (s, page, f) => {
      await page.click("#w-remember");
      const on = await page.evaluate(() => ({ text: document.getElementById("witness").textContent, stored: JSON.parse(localStorage.getItem("overeni-roots-v1")) }));
      expect(f, Object.keys(on.stored.roots).length === 3 && has(on.text, "všechny se shodují"), "remembered 3 roots", on);
      await page.click("#w-forget");
      const off = await page.evaluate(() => ({ stored: localStorage.getItem("overeni-roots-v1"), button: !!document.getElementById("w-remember") }));
      expect(f, off.stored === null && off.button, "forgotten", off);
    },
  },
  {
    name: "sample", note: "sample data: the server's flag does not switch the early-deletion check off; nothing remembered",
    build: (c) => { c.index.sample = true; const f = c.files[D4]; f.start_hash = f.receipts[1].entry_hash; f.dropped = 2; f.receipts = f.receipts.slice(2); },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad" && has(s.receipts[D4].text, "zmizely dřív"), "sample: a young day trimmed is still red", s.days[D4]);
      expect(f, has(s.witness, "U ukázkových dat se nic neukládá") && s.witnessButtons.length === 0, "sample: no memory", s.witness);
    },
  },
  {
    name: "older", note: "nine days; the two oldest fail, so the older-days box opens",
    build: async (c) => {
      const empty = (date) => ({
        day: { count: 0, date, head: core.ZERO, invalid: 0, paths: { claude: 0, rules: 0 }, prev_root: core.ZERO, root: core.ZERO, v: 1, versions: { prompt: [], workflow: [] } },
        anchor: { state: "pending", stamped: "2026-11-04T14:47:03Z", block: null, block_time: null, checked: false },
        files: { day: `day-${date}.json`, ots: null, receipts: null },
      });
      c.index.days.unshift(...["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"].map(empty));
      await reseal(c);
      c.index.days[0].day.root = "a".repeat(64);
    },
    check: async (s, page, f) => {
      const o = s.olderOpen[0];
      expect(f, o && o.open && has(o.text, "Starší dny (2)") && has(o.text, "2 dny neprošly kontrolou"), "older days open and counted", o);
      expect(f, s.days[D4].cls === "st-wait", "recent days unaffected", s.days[D4].cls);
    },
  },
  {
    name: "fragment-old", note: "a link to a day before the first sealed one",
    fragment: "#u-2026-10-01-5",
    check: async (s, page, f) => {
      expect(f, has(s.notices, "starší než první zapečetěný den"), "before the first day", s.notices);
    },
  },
  // ----- the review of 4 Nov 2026, one variant per confirmed finding
  {
    name: "later-anchored-broken", note: "D5 anchored but not built on D4: D4 waiting is not protected",
    build: async (c) => {
      c.entry(D5).anchor = { ...ANCHOR };
      const d = c.entry(D5).day;
      d.prev_root = "b".repeat(64);
      d.head = "b".repeat(64);
      d.root = await core.rootOfHeader(core.headerOf(d));
    },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-wait" && s.days[D5].cls === "st-bad", "D4 violet, D5 red", [s.days[D4].cls, s.days[D5].cls]);
      const t = await tamperRun(page, 3);
      expect(f, t.forger === "t-forger warn" && has(t.verdict, "zatím na Bitcoin čeká"), "honest: D4 can still be sealed again", t.forger);
      expect(f, !has(t.verdict, "už je v Bitcoinu") && !has(t.verdict, "navazuje na tento"), "no claim about D5", t.verdict);
      expect(f, t.chips.at(-1) === "chip-btc chip-btc-wait", "Bitcoin chip waiting", t.chips);
    },
  },
  {
    name: "via-later", note: "D4 waiting, D5 anchored and built on it: D4's root is in Bitcoin through D5",
    build: (c) => anchorDays(c, [D5]),
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-wait" && s.days[D5].cls === "st-ok", "D4 violet, D5 lime", [s.days[D4].cls, s.days[D5].cls]);
      const t = await tamperRun(page, 3);
      expect(f, t.forger === "t-forger" && has(t.verdict, "zapsaný v denním souboru dne 5. 11. 2026") && has(t.verdict, "pozdější datum"), "protected through D5", t.verdict.slice(t.verdict.indexOf("Proto")));
      expect(f, t.chips.at(-1) === "chip-btc chip-btc-ok" && has(t.chipText.at(-1), "přes den 5. 11. 2026"), "Bitcoin chip names D5", t.chipText.at(-1));
    },
  },
  {
    name: "witness-learns-changed", note: "a day shown as changed is never learned by the memory",
    memory: (c) => ({ since: "2026-11-03", roots: { [D3]: c.entry(D3).day.root } }),
    build: async (c) => { const r = c.files[D4].receipts[3].receipt; r.priority = flip(r.priority); await resealDay(c, D4); c.entry(D4).intact = false; },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad" && has(s.days[D4].text, "server hlásí změnu"), "D4 red", s.days[D4].text);
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("overeni-roots-v1")));
      expect(f, !Object.hasOwn(stored.roots, D4) && !Object.hasOwn(stored.roots, D5), "D4 and D5 not learned", Object.keys(stored.roots));
    },
  },
  {
    name: "forget-redraw", note: "Zapomenout takes the memory's red marks away at once",
    memory: () => ({ since: "2026-11-01", roots: { [D4]: "f".repeat(64) } }),
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad", "D4 red by the memory", s.days[D4].cls);
      await page.click("#w-forget");
      await page.waitForFunction((id) => document.getElementById(id) && document.getElementById(id).className === "st-wait", `d-${D4}`, { timeout: 5000 }).catch(() => {});
      const s2 = await seen(page);
      expect(f, s2.days[D4].cls === "st-wait" && !has(s2.summary, "neprošly kontrolou") && !has(s2.summary, "neprošel kontrolou"), "redrawn without the memory", [s2.days[D4].cls, s2.summary]);
      expect(f, cls(rowsOf(s2, D4)) === Array(7).fill("st-wait").join(","), "receipts redrawn", cls(rowsOf(s2, D4)));
    },
  },
  {
    name: "nodayfile-broken", note: "the day file does not load and receipt 4 is changed: 4 stays solid red",
    build: (c) => { c.drop.add(`day-${D4}.json`); const r = c.files[D4].receipts[3].receipt; r.priority = flip(r.priority); },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === ",,,st-bad,,," && has(rows[3].text, "po zapečetění se změnila tato účtenka, nebo některá před ní"), "only the broken link coloured", cls(rows));
      expect(f, s.days[D4].cls === "st-bad", "D4 red", s.days[D4].cls);
    },
  },
  {
    name: "extra-key", note: "an unknown key in the receipts file: intact receipts outlined, not solid red",
    build: (c) => { c.files[D4].note = "x"; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, cls(rows) === Array(7).fill("st-after").join(",") && rows.every((r) => has(r.text, "její den neprošel kontrolou")), "all outlined: cannot be confirmed", cls(rows));
      expect(f, s.days[D4].cls === "st-bad", "D4 red", s.days[D4].cls);
    },
  },
  {
    name: "paths-null", note: "the day object's paths is null: no throw, receipts outlined",
    build: (c) => { c.patchIndex = (ix) => { ix.days[1].day.paths = null; }; },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, rows.length === 7 && !rows.some((r) => r.cls === "st-bad"), "no receipt solid red", cls(rows));
      expect(f, s.days[D4].cls === "st-bad", "D4 red", s.days[D4].cls);
    },
  },
  {
    name: "checked-truthy", note: "checked is \"no\": the anchor cell is not lime",
    build: (c) => { c.entry(D4).anchor = { ...ANCHOR, checked: "no" }; },
    check: async (s, page, f) => {
      const lime = await page.evaluate((id) => !!document.querySelector(`#${id} .ok`), `d-${D4}`);
      expect(f, s.days[D4].cls === "st-wait" && has(s.days[D4].text, "zápis zatím nezkontrolován") && !lime, "violet, not checked, no lime text", s.days[D4].text);
    },
  },
  {
    name: "late-block", note: "D4's block came a week after the day",
    build: (c) => { anchorDays(c, [D3, D4]); c.entry(D4).anchor.block_time = "2026-11-12T03:00:00Z"; },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-ok" && has(s.days[D4].text, "Do Bitcoinu se den zapsal až 7 dní po svém konci"), "late block flagged", s.days[D4].text);
      expect(f, !has(s.days[D3].text, "se den zapsal až"), "a normal block is not flagged", s.days[D3].text);
    },
  },
  {
    name: "sample-memory", note: "sample:true does not switch the memory comparison off",
    memory: () => ({ since: "2026-11-01", roots: { [D4]: "f".repeat(64) } }),
    build: (c) => { c.index.sample = true; },
    check: async (s, page, f) => {
      expect(f, s.days[D4].cls === "st-bad" && has(s.witness, "liší od kódu") && has(s.witness, "ukázková data"), "memory still compared", s.witness);
    },
  },
  {
    name: "tostring", note: "values whose toString is not a function: one red row, not a blank page",
    build: (c) => {
      c.files[D4].receipts[1].receipt.category = { toString: 0 };
      c.patchIndex = (ix) => { ix.days[2].day.date = { toString: 0 }; };
    },
    check: async (s, page, f) => {
      const rows = rowsOf(s, D4);
      expect(f, rows.length === 7 && rows[1].cls === "st-bad", "the receipts table still drawn", cls(rows));
      expect(f, s.days[D4] && has(s.summary, "neprošly kontrolou"), "summary and days drawn", s.summary);
    },
  },
  {
    name: "later-malformed", note: "a null after the last day: the tamper test still runs",
    build: (c) => { c.patchIndex = (ix) => { ix.days.push(null); }; },
    check: async (s, page, f) => {
      const t = await tamperRun(page, 3);
      expect(f, has(t.verdict, "Podvrh se prozradil") && !has(t.verdict, "nepovedl"), "tamper result shown", t.verdict);
    },
  },
];

// ----- running them

async function serve(dir, port) {
  const child = spawn("python", ["-X", "utf8", join(ROOT, "server/overeni/preview.py"), "--data", dir, "--port", String(port)], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/overeni`);
      if (r.status === 200) return child;
    } catch {
      // not up yet
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  child.kill();
  throw new Error(`preview on ${port} did not start: ${err.slice(-500)}`);
}

const browser = await chromium.launch({ executablePath: chrome, headless: true });
let failed = 0;
let port = port0;
try {
  for (const v of VARIANTS) {
    if (only && !only.includes(v.name)) continue;
    const ctx = load();
    if (v.build) await v.build(ctx);
    const dir = join(out, v.name, "data");
    write(ctx, dir);
    const server = await serve(dir, port);
    const url = `http://127.0.0.1:${port}/overeni${v.fragment || ""}`;
    port += 1;
    const fails = [];
    const errors = [];
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      if (v.memory) {
        const mem = JSON.stringify(v.memory(ctx));
        await context.addInitScript((m) => { try { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("overeni-roots-v1", m); sessionStorage.setItem("seeded", "1"); } } catch { /* blocked */ } }, mem);
      }
      const page = await context.newPage();
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("404")) errors.push(m.text()); });
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector("#summary .verdict, #summary .bad", { timeout: 15000 });
      if (shots) {
        await page.evaluate(() => document.querySelectorAll("#receipts details").forEach((d) => { d.open = true; }));
        await page.screenshot({ path: join(out, `${v.name}-1440.png`), fullPage: true });
      }
      const s = await seen(page);
      await v.check(s, page, fails, ctx);
      if (shots) {
        const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        phone.on("pageerror", (e) => errors.push(`390: ${e.message}`));
        await phone.goto(url, { waitUntil: "networkidle" });
        await phone.waitForSelector("#summary .verdict, #summary .bad", { timeout: 15000 });
        await phone.evaluate(() => document.querySelectorAll("#receipts details").forEach((d) => { d.open = true; }));
        await phone.screenshot({ path: join(out, `${v.name}-390.png`), fullPage: true });
        const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        expect(fails, !wide, "no sideways scroll at 390 px");
        // Nothing may cross the 16 px side gutter either (an overflow that ends exactly at the screen edge does not scroll).
        const over = await phone.evaluate(() => [...document.querySelectorAll("main *")].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 1 && r.right > window.innerWidth - 15;
        }).slice(0, 3).map((e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""}.${e.className}`));
        expect(fails, over.length === 0, "nothing past the side gutter at 390 px", over);
        await phone.close();
      }
      await context.close();
    } catch (e) {
      fails.push(`error: ${e.message.split("\n")[0]}`);
    } finally {
      server.kill();
    }
    for (const e of errors) fails.push(`page error: ${e}`);
    if (fails.length) failed += 1;
    console.log(`${fails.length ? "FAIL" : "ok  "} ${v.name}: ${v.note}${fails.map((x) => `\n       - ${x}`).join("")}`);
  }
} finally {
  await browser.close();
}
console.log(failed ? `${failed} variant(s) failed` : "all variants ok");
process.exit(failed ? 1 : 0);
