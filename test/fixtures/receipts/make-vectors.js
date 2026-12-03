// node test/fixtures/receipts/make-vectors.js: writes vectors.json next to it, the byte-exact contract between the n8n
// seal (src/logic), the cron job (server/overeni/demo-seal.py) and the browser verifier (DESIGN-RECEIPTS.md 4.9).
// Deliberately independent of src/logic: the hashes come from node:crypto, C from JSON.stringify with sorted keys
// (the same bytes for these plain-ASCII values), and the receipts are written out by hand next to their rows. The
// values the design document prints are asserted, so the file cannot drift from it.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const H = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const sortDeep = (x) => (Array.isArray(x) ? x.map(sortDeep) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortDeep(x[k])])) : x);
const C = (x) => JSON.stringify(sortDeep(x));
const ZERO = "0".repeat(64);

const P = H("example prompt");
const W = H("example build");
const W2 = H("example build 2");
assert.equal(P, "e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f");
assert.equal(W, "151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449");

/** A uctenky row as the Data Table returns it (get, node version 1.1: dates as ISO strings). */
const row = (id, createdAt, cols) => ({ id, createdAt, updatedAt: createdAt, v: 1, path: "rules", reason: "ai_off", model: "", fallback: false, category: "dotaz", priority: "nizka", checks: "", ares_found: false, prompt: "", workflow: W, ...cols });
/** The receipt a valid row gives. */
const receipt = (r) => sortDeep({
  ares_found: r.ares_found, category: r.category, checks: r.checks ? r.checks.split(",") : [], fallback: r.fallback, model: r.model,
  n: r.id, path: r.path, priority: r.priority, prompt: r.prompt, reason: r.reason, t: r.createdAt, v: r.v, workflow: r.workflow,
});

function seal(date, prevRoot, receipts, invalid) {
  let prev = prevRoot;
  const entries = receipts.map((r) => {
    prev = H(`uctenka/1\n${prev}\n${C(r)}`);
    return { receipt: r, entry_hash: prev };
  });
  const distinct = (key) => [...new Set(receipts.map((r) => r[key]).filter(Boolean))].sort();
  const header = {
    count: receipts.length, date, head: prev, invalid,
    paths: { claude: receipts.filter((r) => r.path === "claude").length, rules: receipts.filter((r) => r.path === "rules").length },
    prev_root: prevRoot, v: 1, versions: { prompt: distinct("prompt"), workflow: distinct("workflow") },
  };
  const root = H(`den/1\n${C(header)}`);
  const day = sortDeep({ ...header, root });
  return { header, root, day, day_file: `${C(day)}\n`, canonical: receipts.map(C), entries, receipts_file: { v: 1, date, prev_root: prevRoot, start_hash: prevRoot, dropped: 0, receipts: entries } };
}

// Day 1: the worked example of section 4.9, the genesis day.
const r41 = row(41, "2026-11-04T09:12:03.512Z", { path: "claude", reason: "", model: "claude-haiku-5-5", category: "poptavka", priority: "stredni", ares_found: true, prompt: P });
const r42 = row(42, "2026-11-04T17:40:55.007Z", { reason: "daily_cap", category: "spam", checks: "ico_missing" });
const d1 = seal("2026-11-04", ZERO, [receipt(r41), receipt(r42)], 0);
assert.equal(d1.canonical[0], '{"ares_found":true,"category":"poptavka","checks":[],"fallback":false,"model":"claude-haiku-5-5","n":41,"path":"claude","priority":"stredni","prompt":"e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f","reason":"","t":"2026-11-04T09:12:03.512Z","v":1,"workflow":"151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"}');
assert.equal(d1.entries[0].entry_hash, "d3af00bf136cf14609457e65a3a94d6bb339865cab049b184a2e77e3c654f9c3");
assert.equal(d1.entries[1].entry_hash, "57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9");
assert.equal(d1.root, "053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60");
assert.equal(d1.day_file, '{"count":2,"date":"2026-11-04","head":"57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9","invalid":0,"paths":{"claude":1,"rules":1},"prev_root":"0000000000000000000000000000000000000000000000000000000000000000","root":"053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60","v":1,"versions":{"prompt":["e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f"],"workflow":["151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"]}}\n');

// Day 2: no receipts; the chain goes on.
const d2 = seal("2026-11-05", d1.root, [], 0);
assert.equal(d2.root, "3ddc2d77ff7fec96ee7d8b6c03e931efbb61c1536a264102046934aa84d76fb9");

// Day 3: two checks codes on one receipt, two receipts at the same millisecond (ordered by n), a second workflow
// version, the server-side fallback, two invalid rows (counted, not chained) and one late row of day 2 (only
// counted in previous_day_rows), given to the seal in a shuffled order.
const r43 = row(43, "2026-11-06T08:00:00.000Z", { reason: "http_529", category: "reklamace", priority: "vysoka", checks: "ico_invalid,message_truncated", prompt: P });
const r44 = row(44, "2026-11-06T12:30:15.250Z", { priority: "stredni", checks: "name_missing" });
const r45 = row(45, "2026-11-06T12:30:15.250Z", { path: "claude", reason: "", model: "claude-opus-5-5", fallback: true, ares_found: true, prompt: P, workflow: W2 });
const bad46 = row(46, "2026-11-06T13:00:00.000Z", { reason: "" }); // rules with no reason
const bad47 = row(47, "2026-11-06T14:00:00.000Z", { category: "neznama" });
const late40 = row(40, "2026-11-05T23:59:59.999Z", {});
const d3 = seal("2026-11-06", d2.root, [receipt(r43), receipt(r44), receipt(r45)], 2);

// Tamper test: receipt 41 with priority vysoka.
const forged = seal("2026-11-04", ZERO, [{ ...receipt(r41), priority: "vysoka" }, receipt(r42)], 0);
const forged2 = seal("2026-11-05", forged.root, [], 0);
assert.equal(forged.entries[0].entry_hash, "3cc8bddf53dd74ce8fcf4112a0233744cd3fe535f0a547f934d07478373a389b");
assert.equal(forged.entries[1].entry_hash, "0693f8c9b2181572d76a147ab65ead114ae79fbf7fc5e2c8a38942c3922e48bf");
assert.equal(forged.root, "9a7ee795bd8c8038626ac603796d78e487c85c2c81fabef5b24cbe0061d769de");
assert.equal(forged2.root, "367b73da35493a6a5b7f0dd1915e6c2c6cd0656f6071dd1292989264c123eded");

const dayVector = (d, rows, extra = {}) => ({
  date: d.header.date, prev_root: d.header.prev_root, rows, ...extra, receipts: d.entries.map((e) => e.receipt), canonical: d.canonical,
  entry_hashes: d.entries.map((e) => e.entry_hash), header: d.header, root: d.root, day: d.day, day_file: d.day_file, receipts_file: d.receipts_file,
});

const vectors = {
  about: "DESIGN-RECEIPTS.md section 4.9: the byte-exact receipts contract. Regenerate with node test/fixtures/receipts/make-vectors.js.",
  P, W, W2, zero_root: ZERO,
  days: [
    dayVector(d1, [r41, r42], { invalid_ids: [], previous_day_rows: 0 }),
    dayVector(d2, [], { invalid_ids: [], previous_day_rows: 0 }),
    dayVector(d3, [bad47, r45, late40, r43, bad46, r44], { invalid_ids: [46, 47], previous_day_rows: 1 }),
  ],
  // The hourly trim of the receipts files and the Data Table clean-up: a receipt goes once t < now - 168 hours.
  trim: [
    { date: "2026-11-04", now: "2026-11-11T09:12:03.512Z", dropped: 0, start_hash: ZERO, kept: [41, 42] },
    {
      date: "2026-11-04", now: "2026-11-11T09:12:03.513Z", dropped: 1, start_hash: d1.entries[0].entry_hash, kept: [42],
      receipts_file: { v: 1, date: "2026-11-04", prev_root: ZERO, start_hash: d1.entries[0].entry_hash, dropped: 1, receipts: [d1.entries[1]] },
    },
    { date: "2026-11-04", now: "2026-11-11T17:40:55.008Z", deleted: true },
  ],
  tamper: {
    date: "2026-11-04", n: 41, field: "priority", value: "vysoka",
    entry_hashes: forged.entries.map((e) => e.entry_hash), root: forged.root, next_root: forged2.root,
  },
  // C must throw on these (as values, and the strings also as object keys).
  reject: ["č", "\"", "\\", "\n", 1.5, -1, 9007199254740992, null],
};
// A day file's bytes, and every hash input, are ASCII.
assert.ok(/^[\x20-\x7e\n]*$/.test(JSON.stringify(vectors.days)));
writeFileSync(new URL("vectors.json", import.meta.url), `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`vectors.json: roots ${vectors.days.map((d) => `${d.date} ${d.root.slice(0, 12)}`).join(", ")}`);
