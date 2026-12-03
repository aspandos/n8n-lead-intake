import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkSealRequest, sealDay } from "../../src/logic/seal.js";
import { sha256Hex } from "../../src/logic/sha256.js";
import {
  ZERO_ROOT, canonical, chainReceipts, checkDay, dayFileText, entryInput, rootInput, headerOf, trimReceiptsFile,
} from "../../src/logic/receipts.js";

const V = JSON.parse(readFileSync(new URL("../fixtures/receipts/vectors.json", import.meta.url), "utf8"));
const nodeSha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const [D1, D2, D3] = V.days;

function shuffle(list, seed) {
  const out = [...list];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test("sealDay reproduces the vectors: receipts, entry hashes, header, root, day file, receipts file", () => {
  for (const d of V.days) {
    const { status, body } = sealDay({ date: d.date, prevRoot: d.prev_root, rows: d.rows });
    assert.equal(status, 200, d.date);
    assert.equal(body.ok, true);
    assert.equal(body.date, d.date);
    assert.deepEqual(body.receipts_file.receipts.map((e) => e.receipt), d.receipts, d.date);
    assert.deepEqual(body.receipts_file.receipts.map((e) => canonical(e.receipt)), d.canonical);
    assert.deepEqual(body.receipts_file.receipts.map((e) => e.entry_hash), d.entry_hashes);
    assert.deepEqual(body.day, d.day);
    assert.equal(body.day.root, d.root);
    assert.equal(body.day_file, d.day_file);
    assert.equal(JSON.stringify(body.receipts_file), JSON.stringify(d.receipts_file));
    assert.deepEqual(body.invalid_ids, d.invalid_ids);
    assert.equal(body.previous_day_rows, d.previous_day_rows);
    // The day file text is C(day) plus exactly one newline, and its root is the hash over the header.
    assert.ok(body.day_file.endsWith("}\n") && !body.day_file.endsWith("\n\n"));
    assert.equal(body.day_file, dayFileText(JSON.parse(body.day_file)));
    assert.equal(nodeSha(rootInput(headerOf(body.day))), body.day.root);
  }
  // The days chain: each prev_root is the root of the day before, the genesis has zeros.
  assert.equal(D1.prev_root, ZERO_ROOT);
  assert.equal(D2.prev_root, D1.root);
  assert.equal(D3.prev_root, D2.root);
  assert.equal(D2.day.head, D1.root); // an empty day's head is its prev_root
  assert.equal(D2.day.count, 0);
});

test("order within a day is t, then n; shuffled rows give byte-identical output", () => {
  assert.deepEqual(D3.receipts.map((r) => r.n), [43, 44, 45]); // 44 and 45 share the millisecond
  const want = sealDay({ date: D3.date, prevRoot: D3.prev_root, rows: D3.rows }).body;
  for (let seed = 1; seed <= 25; seed++) {
    const got = sealDay({ date: D3.date, prevRoot: D3.prev_root, rows: shuffle(D3.rows, seed) }).body;
    assert.equal(got.day_file, want.day_file);
    assert.equal(JSON.stringify(got.receipts_file), JSON.stringify(want.receipts_file));
    assert.deepEqual(got.invalid_ids, want.invalid_ids);
  }
});

test("invalid rows are counted and left out; rows of the day before are only counted; any other day fails", () => {
  const body = sealDay({ date: D3.date, prevRoot: D3.prev_root, rows: D3.rows }).body;
  assert.equal(body.day.invalid, 2);
  assert.equal(body.day.count, 3);
  assert.deepEqual(body.invalid_ids, [46, 47]);
  assert.equal(body.previous_day_rows, 1);
  assert.ok(!body.receipts_file.receipts.some((e) => [40, 46, 47].includes(e.receipt.n)));
  assert.deepEqual(body.rows.map((r) => r.id).sort(), [43, 44, 45, 46, 47]); // day D only
  // A row from two days back, or with no valid time, means the read was wrong: 500, never counted invalid.
  for (const stray of [{ ...D3.rows[1], id: 99, createdAt: "2026-11-04T12:00:00.000Z" }, { ...D3.rows[1], id: 98, createdAt: "2026-11-07T00:00:00.000Z" }, { ...D3.rows[1], createdAt: "bad" }, { id: 5 }, null, "row"]) {
    const r = sealDay({ date: D3.date, prevRoot: D3.prev_root, rows: [...D3.rows, stray] });
    assert.equal(r.status, 500, JSON.stringify(stray));
    assert.equal(r.body.ok, false);
    assert.ok(!("day" in r.body));
  }
});

test("an empty read: the {} item of 'always output data' is dropped, the genesis day is sealed empty", () => {
  for (const rows of [[], [{}], undefined]) {
    const { status, body } = sealDay({ date: "2026-11-05", prevRoot: D1.root, rows });
    assert.equal(status, 200);
    assert.equal(body.day_file, D2.day_file);
    assert.deepEqual(body.receipts_file.receipts, []);
    assert.equal(body.receipts_file.start_hash, D1.root);
  }
  const genesis = sealDay({ date: "2026-11-03", prevRoot: ZERO_ROOT, rows: [{}] }).body;
  const header = { count: 0, date: "2026-11-03", head: ZERO_ROOT, invalid: 0, paths: { claude: 0, rules: 0 }, prev_root: ZERO_ROOT, v: 1, versions: { prompt: [], workflow: [] } };
  assert.equal(genesis.day.root, nodeSha(`den/1\n${JSON.stringify(header)}`));
});

test("createdAt as a Date, as SQLite text and as an ISO string seals the same day", () => {
  const base = D1.rows;
  const variants = [
    base,
    base.map((r) => ({ ...r, createdAt: new Date(r.createdAt) })),
    base.map((r) => ({ ...r, createdAt: r.createdAt.replace("T", " ").replace("Z", "") })),
  ];
  for (const rows of variants) assert.equal(sealDay({ date: D1.date, prevRoot: ZERO_ROOT, rows }).body.day_file, D1.day_file);
});

test("bad requests: not a real date, not 64 hex", () => {
  for (const [date, prev] of [["2026-02-30", ZERO_ROOT], ["2026-11-4", ZERO_ROOT], ["2026-11-04", "0".repeat(63)], ["2026-11-04", ZERO_ROOT.toUpperCase().replace(/0/g, "A")], [undefined, undefined]]) {
    assert.equal(sealDay({ date, prevRoot: prev, rows: [] }).status, 400, `${date} ${prev}`);
    const check = checkSealRequest({ date, prev_root: prev }, Date.parse("2030-01-01T00:00:00Z"));
    assert.deepEqual(check, { ok: false, status: 400, body: { ok: false, error: "bad_request" } });
  }
  for (const body of ["hello", null, [], 42, { date: "2026-11-04" }]) assert.equal(checkSealRequest(body, Date.now()).status, 400);
});

test("a day can be sealed from 00:30 UTC of the next day; the read range ends in Z", () => {
  const body = { date: "2026-11-04", prev_root: ZERO_ROOT, rows: D1.rows };
  assert.equal(checkSealRequest(body, Date.parse("2026-11-05T00:29:59.999Z")).status, 409);
  assert.deepEqual(checkSealRequest(body, Date.parse("2026-11-04T12:00:00Z")).body, { ok: false, error: "day_not_over" });
  const ok = checkSealRequest(body, Date.parse("2026-11-05T00:30:00.000Z"));
  assert.equal(ok.ok, true);
  assert.equal(ok.from, "2026-11-03T00:00:00.000Z");
  assert.equal(ok.to, "2026-11-05T00:00:00.000Z");
  // Rows from the body count only on the test webhook.
  assert.equal(ok.source, "table");
  assert.equal(ok.rows, null);
  const test = checkSealRequest(body, Date.parse("2026-11-05T00:30:00.000Z"), { test: true });
  assert.equal(test.source, "test");
  assert.equal(test.rows.length, 2);
  // Across the switch to winter time in Prague the UTC day still has 24 hours.
  const dst = checkSealRequest({ date: "2026-10-25", prev_root: ZERO_ROOT }, Date.parse("2026-10-26T00:30:00Z"));
  assert.equal(dst.from, "2026-10-24T00:00:00.000Z");
  assert.equal(dst.to, "2026-10-26T00:00:00.000Z");
});

test("re-sealing is idempotent: the same rows and prev_root give the same bytes", () => {
  const a = sealDay({ date: D1.date, prevRoot: ZERO_ROOT, rows: D1.rows }).body;
  const b = sealDay({ date: D1.date, prevRoot: ZERO_ROOT, rows: JSON.parse(JSON.stringify(D1.rows)) }).body;
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  // Another prev_root changes every hash, not the receipts.
  const c = sealDay({ date: D1.date, prevRoot: D3.root, rows: D1.rows }).body;
  assert.deepEqual(c.receipts_file.receipts.map((e) => e.receipt), D1.receipts);
  assert.notEqual(c.day.root, D1.root);
  assert.notEqual(c.receipts_file.receipts[0].entry_hash, D1.entry_hashes[0]);
});

test("tamper test: a changed receipt fails, every later one fails, then the head and the next day's root", () => {
  const forged = D1.receipts.map((r) => (r.n === V.tamper.n ? { ...r, [V.tamper.field]: V.tamper.value } : r));
  const { entries, head } = chainReceipts(forged, ZERO_ROOT, sha256Hex);
  assert.deepEqual(entries.map((e) => e.entry_hash), V.tamper.entry_hashes);
  const header = { ...headerOf(D1.day), head };
  assert.equal(sha256Hex(rootInput(header)), V.tamper.root);
  const next = { ...headerOf(D2.day), prev_root: V.tamper.root, head: V.tamper.root };
  assert.equal(sha256Hex(rootInput(next)), V.tamper.next_root);
  // What the verifier sees: the published day file, the receipts file with the forged receipt.
  const file = { ...D1.receipts_file, receipts: D1.receipts_file.receipts.map((e, i) => (i === 0 ? { ...e, receipt: forged[0] } : e)) };
  const check = checkDay(D1.day, file, sha256Hex);
  assert.equal(check.ok, false);
  assert.equal(check.rootOk, true);
  assert.equal(check.headOk, false);
  assert.deepEqual(check.receipts, [false, false]);
  // Untouched, every day checks.
  for (const d of V.days) assert.deepEqual(checkDay(d.day, d.receipts_file, sha256Hex), { ok: true, rootOk: true, headOk: true, receipts: d.receipts.map(() => true), problems: [] });
  // A changed day object breaks its root.
  assert.deepEqual(checkDay({ ...D2.day, invalid: 1 }, null, sha256Hex).problems, ["root"]);
});

test("the 7-day clean-up selection: a receipt goes once t < now - 168 h; start_hash keeps the rest bound", () => {
  for (const c of V.trim) {
    const out = trimReceiptsFile(D1.receipts_file, Date.parse(c.now));
    if (c.deleted) {
      assert.equal(out, null, c.now);
      continue;
    }
    assert.equal(out.dropped, c.dropped, c.now);
    assert.equal(out.start_hash, c.start_hash);
    assert.deepEqual(out.receipts.map((e) => e.receipt.n), c.kept);
    if (c.receipts_file) assert.equal(JSON.stringify(out), JSON.stringify(c.receipts_file));
    // The pruned file still checks against the day file (paths and versions are not checked once a receipt is gone).
    assert.ok(checkDay(D1.day, out, sha256Hex).ok, c.now);
  }
  // Across a DST change the cut-off is 168 real hours: 2026-10-25 has 25 hours in Prague.
  const file = { v: 1, date: "2026-10-22", prev_root: ZERO_ROOT, start_hash: ZERO_ROOT, dropped: 0, receipts: [{ receipt: { t: "2026-10-22T10:00:00.000Z" }, entry_hash: "a".repeat(64) }, { receipt: { t: "2026-10-22T11:00:00.000Z" }, entry_hash: "b".repeat(64) }] };
  const out = trimReceiptsFile(file, Date.parse("2026-10-29T10:30:00.000Z"));
  assert.equal(out.dropped, 1);
  assert.equal(out.start_hash, "a".repeat(64));
  // A forged start_hash cannot reach the anchored head.
  assert.equal(checkDay(D1.day, { ...trimReceiptsFile(D1.receipts_file, Date.parse(V.trim[1].now)), start_hash: "f".repeat(64) }, sha256Hex).headOk, false);
});

test("no personal field can reach a public file: extra columns, free text and invalid rows stay out", () => {
  const secret = ["Jan Novák", "jan.novak@example.com", "27082440", "Sklárna Novák s.r.o.", "Dobrý den, poptávám 200 sklenic", "192.0.2.44"];
  const rows = [
    // Extra columns someone added to the table by hand: never repeated.
    { ...D1.rows[0], message: secret[4], ico: secret[2], firma: secret[3], email: secret[1], ip: secret[5], jmeno: secret[0] },
    // Free text in receipt columns: the row is invalid, so only its id (a number) is listed.
    { ...D1.rows[1], id: 50, reason: `request_failed: ${secret[0]}` },
    { ...D1.rows[1], id: 51, model: secret[0], path: "claude", reason: "", prompt: V.P },
    { ...D1.rows[1], id: 52, category: secret[4] },
    { ...D1.rows[1], id: 53, checks: `ico_missing,${secret[1]}` },
  ];
  const { body } = sealDay({ date: D1.date, prevRoot: ZERO_ROOT, rows });
  const published = body.day_file + JSON.stringify(body.receipts_file);
  for (const s of secret) assert.ok(!published.includes(s), `"${s}" in a public file`);
  for (const s of ["message", "firma", "email", "jmeno", "\"ip\""]) assert.ok(!JSON.stringify(body.rows).includes(s), `column ${s} repeated in rows`);
  assert.deepEqual(body.invalid_ids, [50, 51, 52, 53]);
  assert.equal(body.day.count, 1);
  assert.equal(body.day.invalid, 4);
  // The published files are ASCII only: no character of any visitor text can be in them.
  assert.ok(/^[\x20-\x7e\n]*$/.test(published));
  // And the receipt keys are exactly the 13 public ones.
  for (const e of body.receipts_file.receipts) assert.deepEqual(Object.keys(e.receipt).sort(), Object.keys(D1.receipts[0]).sort());
  // entryInput refuses anything C refuses, so a non-ASCII receipt cannot even be hashed.
  assert.throws(() => entryInput(ZERO_ROOT, { ...D1.receipts[0], model: secret[0] }));
});
