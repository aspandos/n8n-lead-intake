// Tests of the verify page's checks (server/www/overeni-core.js) in Node, without a browser (DESIGN-RECEIPTS.md,
// section 17): node --test server/overeni/tests/ (npm test runs it too, under TZ=UTC and TZ=Europe/Prague).
// The page must agree byte for byte with n8n (src/logic/receipts.js) and demo-seal (server/overeni/demo-seal.py):
// the shared vectors, the committed sample folder (written by demo-seal) and a field-by-field cross-check of the
// receipt rules against src/logic/receipts.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as core from "../../www/overeni-core.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const VECTORS = join(ROOT, "test", "fixtures", "receipts", "vectors.json");
const N8N_LOGIC = join(ROOT, "src", "logic", "receipts.js");
const FIXTURE = join(HERE, "fixtures", "data");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));

const DESIGN = {
  e1: "d3af00bf136cf14609457e65a3a94d6bb339865cab049b184a2e77e3c654f9c3",
  e2: "57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9",
  root1: "053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60",
  root2: "3ddc2d77ff7fec96ee7d8b6c03e931efbb61c1536a264102046934aa84d76fb9",
  tampered: [
    "3cc8bddf53dd74ce8fcf4112a0233744cd3fe535f0a547f934d07478373a389b",
    "0693f8c9b2181572d76a147ab65ead114ae79fbf7fc5e2c8a38942c3922e48bf",
  ],
  tamperedRoot: "9a7ee795bd8c8038626ac603796d78e487c85c2c81fabef5b24cbe0061d769de",
  tamperedNext: "367b73da35493a6a5b7f0dd1915e6c2c6cd0656f6071dd1292989264c123eded",
};

function fixture() {
  const index = readJson(join(FIXTURE, "index.json"));
  const days = index.days.map((e) => e.day);
  const texts = {};
  const files = {};
  for (const e of index.days) {
    texts[e.day.date] = readFileSync(join(FIXTURE, e.files.day), "utf8");
    if (e.files.receipts) files[e.day.date] = readJson(join(FIXTURE, e.files.receipts));
  }
  return { index, days, texts, files };
}

test("the design's worked example (4.9), the built-in sample and the tamper cascade", async () => {
  const { days, files } = await core.sampleDays();
  assert.equal(days[0].root, DESIGN.root1);
  assert.equal(days[1].root, DESIGN.root2);
  const file = files["2026-11-04"];
  assert.deepEqual(file.receipts.map((e) => e.entry_hash), [DESIGN.e1, DESIGN.e2]);
  assert.equal(
    core.canonical(file.receipts[0].receipt),
    '{"ares_found":true,"category":"poptavka","checks":[],"fallback":false,"model":"claude-haiku-5-5","n":41,"path":"claude","priority":"stredni","prompt":"e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f","reason":"","t":"2026-11-04T09:12:03.512Z","v":1,"workflow":"151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"}',
  );
  assert.ok((await core.checkChain(days)).every((d) => d.ok));
  assert.ok((await core.checkReceipts(days[0], file)).ok);
  const t = await core.tamper(days, files, 0, 0, "priority", "vysoka");
  assert.deepEqual(t.receipts.map((r) => r.computed), DESIGN.tampered);
  assert.deepEqual(t.receipts.map((r) => r.ok), [false, false]);
  assert.equal(t.root, DESIGN.tamperedRoot);
  assert.equal(t.rootOk, false);
  assert.equal(t.headOk, false);
  assert.deepEqual(t.later, [{ date: "2026-11-05", ok: false, root: DESIGN.tamperedNext, published: DESIGN.root2 }]);
  // Changing a later receipt leaves the earlier one matching.
  const t2 = await core.tamper(days, files, 0, 1, "category", "poptavka");
  assert.deepEqual(t2.receipts.map((r) => r.ok), [true, false]);
  // The same value again changes nothing.
  const same = await core.tamper(days, files, 0, 0, "priority", "stredni");
  assert.ok(same.rootOk && same.later.every((l) => l.ok));
});

test("canonical form C (4.4)", () => {
  assert.equal(core.canonical({ b: [true, 0], a: { d: "x", c: 2 ** 53 - 1 } }), '{"a":{"c":9007199254740991,"d":"x"},"b":[true,0]}');
  for (const bad of ["č", '"', "\\", "\n", 1.5, -1, 2 ** 53, null, undefined, NaN, Infinity, { "č": 1 }, [null], () => 1, 1n]) {
    assert.throws(() => core.canonical(bad), undefined, String(bad));
  }
});

test("shared vectors: every day, the trim cases, the tamper case and the rejects", { skip: !existsSync(VECTORS) && "no vectors.json" }, async () => {
  const v = readJson(VECTORS);
  const days = v.days.map((d) => d.day);
  const chain = await core.checkChain(days);
  assert.deepEqual(chain.map((c) => c.problems), days.map(() => []));
  const files = {};
  for (const d of v.days) {
    assert.ok(core.checkDayText(d.day, d.day_file), d.date);
    assert.equal(core.dayError(d.day), "", d.date);
    const res = await core.checkReceipts(d.day, d.receipts_file);
    if (d.receipts_file.receipts.length) {
      assert.deepEqual(res.problems, [], d.date);
      assert.deepEqual(res.receipts.map((r) => r.computed), d.entry_hashes, d.date);
      files[d.date] = d.receipts_file;
    } else {
      // An empty receipts file is never published (4.6); its shape check reports nothing worse than "receipts".
      assert.equal(d.day.count, 0);
    }
  }
  for (const c of v.trim) {
    if (c.receipts_file) {
      const day = v.days.find((d) => d.date === c.date).day;
      const res = await core.checkReceipts(day, c.receipts_file);
      assert.deepEqual(res.problems, [], `trim ${c.now}`);
      assert.deepEqual(c.receipts_file.receipts.map((e) => e.receipt.n), c.kept);
    }
  }
  const at = days.findIndex((d) => d.date === v.tamper.date);
  const k = files[v.tamper.date].receipts.findIndex((e) => e.receipt.n === v.tamper.n);
  const t = await core.tamper(days, files, at, k, v.tamper.field, v.tamper.value);
  assert.deepEqual(t.receipts.map((r) => r.computed), v.tamper.entry_hashes);
  assert.equal(t.root, v.tamper.root);
  assert.equal(t.later[0].root, v.tamper.next_root);
  assert.ok(t.later.every((l) => !l.ok), "every later day fails");
  for (const bad of v.reject) {
    assert.throws(() => core.canonical(bad));
    if (typeof bad === "string") assert.throws(() => core.canonical({ [bad]: 1 }));
  }
});

test("the committed sample folder (written by demo-seal) checks out", async () => {
  const { index, days, texts, files } = fixture();
  assert.equal(index.sample, true);
  assert.deepEqual((await core.checkChain(days)).map((c) => c.ok), [true, true, true]);
  for (const d of days) {
    assert.ok(core.checkDayText(d, texts[d.date]), d.date);
    assert.deepEqual(JSON.parse(texts[d.date]), d, `index.json and day-${d.date}.json agree`);
  }
  for (const [date, file] of Object.entries(files)) {
    const res = await core.checkReceipts(days.find((d) => d.date === date), file);
    assert.deepEqual(res.problems, [], date);
  }
  assert.equal(days[2].invalid, 1, "the sample's third day holds one invalid row");
});

test("broken chains: genesis, prev_root, gap, root, shape", async () => {
  const { days } = fixture();
  const gap = await core.checkChain([days[0], days[2]]);
  assert.deepEqual(gap[1].problems, ["prev_root", "gap"]);
  const later = await core.checkChain(days.slice(1));
  assert.deepEqual(later[0].problems, ["genesis"]);
  const changed = clone(days);
  changed[1].count = 0;
  changed[1].invalid = 1;
  const res = await core.checkChain(changed);
  assert.deepEqual(res.map((r) => r.problems), [[], ["root"], []]);
  const bad = clone(days);
  bad[0].extra = 1;
  assert.deepEqual((await core.checkChain(bad))[0].problems, ["keys"]);
  const nonAscii = clone(days);
  nonAscii[0].versions.prompt = ["č".repeat(64)];
  assert.deepEqual((await core.checkChain(nonAscii))[0].problems, ["versions"]);
});

test("a day file that is not exactly C(day) + newline fails", () => {
  const { days, texts } = fixture();
  const text = texts[days[0].date];
  assert.ok(core.checkDayText(days[0], text));
  assert.equal(core.checkDayText(days[0], text.replace("\n", "\r\n")), false);
  assert.equal(core.checkDayText(days[0], text.trimEnd()), false);
  assert.equal(core.checkDayText(days[0], JSON.stringify(days[0], null, 1) + "\n"), false);
  const other = clone(days[0]);
  other.count = 3;
  assert.equal(core.checkDayText(other, text), false, "index.json differs from the day file");
  assert.equal(core.checkDayText(days[0], null), false);
});

test("a changed receipt fails with every later one; order, count and dropped are checked", async () => {
  const { days, files } = fixture();
  const day = days[2];
  const file = files[day.date];
  assert.ok(file.receipts.length >= 3);
  const changed = clone(file);
  changed.receipts[1].receipt.priority = changed.receipts[1].receipt.priority === "nizka" ? "vysoka" : "nizka";
  const res = await core.checkReceipts(day, changed);
  assert.deepEqual(res.receipts.map((r) => r.ok), file.receipts.map((_, i) => i < 1));
  assert.ok(res.problems.includes("receipts") && res.problems.includes("head"));
  const swapped = clone(file);
  [swapped.receipts[0], swapped.receipts[1]] = [swapped.receipts[1], swapped.receipts[0]];
  assert.equal((await core.checkReceipts(day, swapped)).receipts[1].error, "order");
  const lost = clone(file);
  lost.receipts.pop();
  assert.ok((await core.checkReceipts(day, lost)).problems.includes("count"));
  // Trimmed by hand the way demo-seal trims: dropped and start_hash move on together.
  const trimmed = clone(file);
  trimmed.start_hash = trimmed.receipts[0].entry_hash;
  trimmed.dropped = 1;
  trimmed.receipts.shift();
  assert.deepEqual((await core.checkReceipts(day, trimmed)).problems, []);
  const noStart = clone(trimmed);
  noStart.start_hash = file.prev_root;
  assert.ok((await core.checkReceipts(day, noStart)).problems.includes("head"));
  assert.deepEqual((await core.checkReceipts(day, { receipts: [] })).problems, ["shape"]);
  assert.deepEqual((await core.checkReceipts(day, null)).problems, ["shape"]);
});

test("tamper on the sample folder: the next day re-chained from its receipts file", async () => {
  const { days, files } = fixture();
  const t = await core.tamper(days, files, 0, 0, "priority", "vysoka");
  assert.equal(t.rootOk, false);
  assert.deepEqual(t.later.map((l) => l.date), ["2026-11-05", "2026-11-06"]);
  assert.ok(t.later.every((l) => !l.ok));
  const last = await core.tamper(days, files, 2, 0, "category", "spam");
  assert.deepEqual(last.later, []);
  assert.equal(last.rootOk, false);
});

test("receipt rules match src/logic/receipts.js field by field", { skip: !existsSync(N8N_LOGIC) && "no src/logic/receipts.js" }, async () => {
  const n8n = await import(pathToFileURL(N8N_LOGIC).href);
  const { files } = await core.sampleDays();
  const [claude, rules] = files["2026-11-04"].receipts.map((e) => e.receipt);
  const variants = [];
  const add = (base, change) => variants.push({ ...base, ...change });
  for (const base of [claude, rules]) {
    add(base, {});
    for (const [field, values] of Object.entries({
      v: [0, 2, "1", true],
      n: [0, -1, 1.5, "41", 2 ** 53, 2 ** 53 - 1, true],
      t: ["2026-11-04T09:12:03.512", "2026-11-04 09:12:03.512Z", "2026-02-30T09:12:03.512Z", "2026-11-04T24:00:00.000Z", "2026-11-03T09:12:03.512Z", ""],
      path: ["ai", "", "Claude"],
      reason: ["", "ai_off", "daily_cap", "http_529", "http_600", "http_NNN", "filter_down", "filter_down: version", "other", "x"],
      model: ["", "claude-haiku-5-5", "Claude", "-x", "a".repeat(65), "unknown"],
      fallback: [true, false, 0, null],
      category: ["poptavka", "jine", "poptávka", ""],
      priority: ["vysoka", "high", ""],
      checks: [[], ["ico_missing"], ["ico_missing", "ico_invalid"], ["ico_invalid", "ico_invalid"], ["x"], "ico_missing"],
      ares_found: [true, false, "true", null],
      prompt: ["", "E".repeat(64), "e".repeat(64), "e".repeat(63)],
      workflow: ["", "f".repeat(64), "f".repeat(64) + "\n"],
    })) {
      for (const value of values) add(base, { [field]: value });
    }
    const extra = { ...base, extra: 1 };
    variants.push(extra);
    const { prompt, ...missing } = base;
    variants.push(missing);
    // Every reason code n8n knows, with and without a prompt version, so a code or a no-prompt rule missing from the
    // browser copy shows up here.
    for (const code of n8n.REASON_CODES.map((c) => (c === "http_NNN" ? "http_503" : c))) {
      for (const p of ["", claude.prompt]) add(base, { reason: code, prompt: p });
    }
  }
  variants.push(null, [], "receipt");
  let valid = 0;
  for (const r of variants) {
    const want = n8n.receiptError(r, "2026-11-04");
    assert.equal(core.receiptError(r, "2026-11-04"), want, JSON.stringify(r));
    assert.equal(core.receiptError(r), n8n.receiptError(r), JSON.stringify(r));
    if (!want) {
      valid += 1;
      assert.equal(core.canonical(r), n8n.canonical(r));
    }
  }
  assert.ok(valid > 10, "the variants include valid receipts");
  for (const pair of [[claude, rules], [rules, claude], [claude, { ...claude, n: 40 }], [claude, { ...claude, model: "claude-haiku-5-4" }]]) {
    assert.equal(Math.sign(core.compareReceipts(...pair)), Math.sign(n8n.compareReceipts(...pair)));
  }
});

test("filter_down (DESIGN-SHIELD.md 4.6): the page accepts it without a prompt version, refuses it with one, and chains it", { skip: !existsSync(N8N_LOGIC) && "no src/logic/receipts.js" }, async () => {
  const n8n = await import(pathToFileURL(N8N_LOGIC).href);
  // The browser copy's lists are the n8n ones (http_NNN is the page's HTTP_REASON pattern).
  assert.deepEqual(core.REASONS, n8n.REASON_CODES.filter((c) => c !== "http_NNN"));
  assert.deepEqual(core.UNSENT, n8n.UNSENT_REASONS);
  const { days, files } = await core.sampleDays();
  const [claude, rules] = files["2026-11-04"].receipts.map((e) => e.receipt);
  const down = { ...rules, reason: "filter_down", prompt: "" };
  assert.equal(core.isReason("filter_down"), true);
  assert.equal(core.receiptError(down, "2026-11-04"), "");
  assert.equal(core.receiptError({ ...down, prompt: claude.prompt }), "prompt");
  assert.equal(core.receiptError({ ...down, path: "claude", model: claude.model, prompt: claude.prompt }), "reason");
  assert.equal(core.receiptError({ ...down, reason: "filter_down: request_failed" }), "reason");
  // The old receipts stay valid: the sample day still checks out, and a day sealed with a filter_down receipt chains.
  assert.ok((await core.checkReceipts(days[0], files["2026-11-04"])).ok);
  for (const old of ["ai_off", "daily_cap"]) assert.equal(core.receiptError({ ...rules, reason: old }), "");
  assert.equal(core.receiptError({ ...rules, reason: "http_529", prompt: claude.prompt }), "");
  const e1 = await core.entryHash(core.ZERO, claude);
  const e2 = await core.entryHash(e1, down);
  const header = { count: 2, date: "2026-11-04", head: e2, invalid: 0, paths: { claude: 1, rules: 1 }, prev_root: core.ZERO, v: 1, versions: { prompt: [claude.prompt], workflow: [claude.workflow] } };
  const day = { ...header, root: await core.rootOfHeader(header) };
  const file = { v: 1, date: day.date, prev_root: core.ZERO, start_hash: core.ZERO, dropped: 0, receipts: [{ receipt: claude, entry_hash: e1 }, { receipt: down, entry_hash: e2 }] };
  assert.equal(core.dayError(day), "");
  assert.deepEqual((await core.checkReceipts(day, file)).problems, []);
  // The same day with a prompt version on the filter_down receipt fails it.
  const bad = { ...down, prompt: claude.prompt };
  const res = await core.checkReceipts(day, { ...file, receipts: [file.receipts[0], { receipt: bad, entry_hash: await core.entryHash(e1, bad) }] });
  assert.deepEqual(res.receipts.map((r) => r.error), ["", "prompt"]);
});

test("small helpers: dates, file names, the result page's fragment, Czech plurals", () => {
  assert.ok(core.isDate("2026-11-04"));
  for (const d of ["2026-02-30", "20261104", "2026-11-4", "2026-11-04\n", null]) assert.equal(core.isDate(d), false, String(d));
  assert.equal(core.shiftDate("2026-12-31", 1), "2027-01-01");
  assert.equal(core.shiftDate("2026-03-29", 1), "2026-03-30", "no daylight-saving shift");
  assert.equal(core.fileName("day", "2026-11-04", "day-2026-11-04.json"), "day-2026-11-04.json");
  assert.equal(core.fileName("ots", "2026-11-04", "day-2026-11-04.json.ots"), "day-2026-11-04.json.ots");
  assert.equal(core.fileName("receipts", "2026-11-04", "../index.json"), null);
  assert.equal(core.fileName("day", "2026-11-04", "https://example.com/day-2026-11-04.json"), null);
  assert.deepEqual(core.parseFragment("#u-2026-11-04-41"), { date: "2026-11-04", n: 41 });
  for (const h of ["#u-2026-02-30-1", "#u-2026-11-04-0", "#u-2026-11-04-041", "#u-2026-11-04-1x", "", null, "#u-2026-11-04-99999999999999999"]) {
    assert.equal(core.parseFragment(h), null, String(h));
  }
  assert.deepEqual([0, 1, 2, 4, 5, 11].map((n) => core.czPlural(n, "účtenka", "účtenky", "účtenek")), ["účtenek", "účtenka", "účtenky", "účtenky", "účtenek", "účtenek"]);
});
