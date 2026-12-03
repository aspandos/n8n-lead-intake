import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { sha256Hex } from "../../src/logic/sha256.js";
import {
  canonical, isUtcDate, shiftUtcDate, createdAtToT, rowToReceipt, receiptError, reasonLabel, isReasonCode, CHECK_CODES,
  REASON_CODES, REASON_LABELS, UNSENT_REASONS,
} from "../../src/logic/receipts.js";
import { reasonCode, receiptRow } from "../../src/logic/receipt.js";
import * as core from "../../server/www/overeni-core.js";
import { finishLead, processLead } from "../../src/logic/pipeline.js";
import { normalizeLead } from "../../src/logic/normalize.js";
import { parseClaudeResponse } from "../../src/logic/claude.js";

const nodeSha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const P = nodeSha("example prompt");
const W = nodeSha("example build");
const VERSIONS = { prompt: P, workflow: W };

test("sha256Hex matches node:crypto: NIST vectors, block edges, random and non-ASCII text", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  for (let n = 0; n <= 300; n++) {
    const s = Array.from({ length: n }, (_, i) => String.fromCharCode(0x20 + ((i * 7 + n) % 95))).join("");
    assert.equal(sha256Hex(s), nodeSha(s), `length ${n}`);
  }
  for (const s of ["č", "Účtenka rozhodnutí", "😀 emoji", "a".repeat(55) + "é", "\u0000\n\r\t"]) assert.equal(sha256Hex(s), nodeSha(s), s);
  for (let i = 0; i < 50; i++) {
    const s = Array.from({ length: Math.floor(Math.random() * 300) }, () => String.fromCodePoint(Math.floor(Math.random() * 0x2fff) + 1)).join("");
    assert.equal(sha256Hex(s), nodeSha(s));
  }
});

test("canonical: sorted keys, nested objects, arrays in order, plain decimal integers", () => {
  assert.equal(canonical({ b: 1, a: [true, false, "x"], c: { z: 0, y: "" } }), '{"a":[true,false,"x"],"b":1,"c":{"y":"","z":0}}');
  assert.equal(canonical({ B: 1, a: 2, _: 3, "0": 4 }), '{"0":4,"B":1,"_":3,"a":2}'); // code point order
  assert.equal(canonical([]), "[]");
  assert.equal(canonical({}), "{}");
  assert.equal(canonical(Number.MAX_SAFE_INTEGER), "9007199254740991");
  assert.equal(canonical(0), "0");
  assert.equal(canonical(" ~!#$%&'()*+,-./:;<=>?@[]^_`{|}"), `" ~!#$%&'()*+,-./:;<=>?@[]^_\`{|}"`);
  // The same bytes as JSON.stringify with sorted keys, for these types.
  const x = { z: [1, { b: "q", a: true }], a: "w" };
  assert.equal(canonical(x), JSON.stringify({ a: "w", z: [1, { a: true, b: "q" }] }));
});

test("canonical rejects everything outside its types: č, quote, backslash, controls, floats, negatives, null, undefined", () => {
  const vectors = JSON.parse(readFileSync(new URL("../fixtures/receipts/vectors.json", import.meta.url), "utf8"));
  for (const bad of vectors.reject) {
    assert.throws(() => canonical(bad), undefined, JSON.stringify(bad));
    assert.throws(() => canonical([bad]));
    if (typeof bad === "string") assert.throws(() => canonical({ [bad]: 1 }), undefined, `key ${JSON.stringify(bad)}`);
  }
  for (const bad of [undefined, NaN, Infinity, -0.5, 2 ** 53, 1n, () => 1, Symbol("s"), "\u007f", " "]) assert.throws(() => canonical(bad));
  // A key JSON.stringify would silently drop.
  assert.throws(() => canonical({ a: undefined }));
  // A hole in an array.
  assert.throws(() => canonical([1, , 2])); // eslint-disable-line no-sparse-arrays
});

test("dates: real calendar days only, UTC arithmetic", () => {
  for (const d of ["2026-11-04", "2024-02-29", "2026-12-31", "2026-01-01"]) assert.equal(isUtcDate(d), true, d);
  for (const d of ["2026-02-30", "2026-02-29", "2026-11-4", "2026-13-01", "2026-00-10", "20261104", "2026-11-04T00:00:00Z", "", null, 20261104]) assert.equal(isUtcDate(d), false, String(d));
  assert.equal(shiftUtcDate("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftUtcDate("2026-10-25", 1), "2026-10-26"); // the night Prague leaves summer time
  assert.equal(shiftUtcDate("2026-12-31", 1), "2027-01-01");
});

test("createdAt as a Date, as SQLite's UTC text and as an ISO string gives the same t", () => {
  const t = "2026-11-04T09:12:03.512Z";
  assert.equal(createdAtToT(t), t);
  assert.equal(createdAtToT(new Date(t)), t);
  assert.equal(createdAtToT("2026-11-04 09:12:03.512"), t);
  assert.equal(createdAtToT("2026-11-04T09:12:03.512"), t);
  assert.equal(createdAtToT("2026-11-04 09:12:03.5"), "2026-11-04T09:12:03.500Z");
  assert.equal(createdAtToT("2026-11-04 09:12:03"), "2026-11-04T09:12:03.000Z");
  for (const bad of ["2026-02-30T10:00:00.000Z", "2026-11-04T24:00:00.000Z", "2026-11-04T09:12:03.512+01:00", "yesterday", "", null, undefined, 1730000000000, {}, new Date(NaN)]) {
    assert.equal(createdAtToT(bad), "", String(bad));
  }
});

test("reasonCode: every raw reason the code produces maps to a fixed code, never to its text", () => {
  const cases = [
    [{ ok: true }, [], ""],
    [null, [], "ai_off"],
    [{ ok: false, reason: "ai_off" }, [], "ai_off"],
    [{ ok: false, reason: "" }, [], "ai_off"],
    [{ ok: false, reason: "ai_off" }, ["ico_missing", "ai_daily_cap"], "daily_cap"],
    [{ ok: false, reason: "request_failed: getaddrinfo ENOTFOUND api.anthropic.com Jan Novák" }, [], "request_failed"],
    [{ ok: false, reason: "request_failed: no response" }, [], "request_failed"],
    [{ ok: false, reason: "http_401 authentication_error" }, [], "http_401"],
    [{ ok: false, reason: "http_529 overloaded_error" }, [], "http_529"],
    [{ ok: false, reason: "http_400" }, [], "http_400"],
    [{ ok: false, reason: "http_4011" }, [], "other"],
    [{ ok: false, reason: "http_600" }, [], "other"],
    [{ ok: false, reason: "refusal cyber" }, [], "refusal"],
    [{ ok: false, reason: "refusal" }, [], "refusal"],
    [{ ok: false, reason: "stop_max_tokens" }, [], "stop_max_tokens"],
    [{ ok: false, reason: "stop_pause_turn" }, [], "stop_other"],
    [{ ok: false, reason: "stop_undefined" }, [], "stop_other"],
    [{ ok: false, reason: "bad_json" }, [], "bad_json"],
    [{ ok: false, reason: "<script>alert(1)</script>" }, [], "other"],
    // The personal-data filter's failures (DESIGN-SHIELD.md 4.6), whatever the sub-code; checked before the others.
    [{ ok: false, reason: "filter_down: request_failed" }, [], "filter_down"],
    [{ ok: false, reason: "filter_down: version" }, [], "filter_down"],
    [{ ok: false, reason: "filter_down: http_503" }, [], "filter_down"],
    [{ ok: false, reason: "filter_down: leak_check" }, [], "filter_down"],
    [{ ok: false, reason: "filter_down: bad_answer" }, ["ai_daily_cap"], "filter_down"],
    [{ ok: false, reason: "request_failed: filter_down" }, [], "request_failed"],
  ];
  for (const [ai, flags, want] of cases) {
    assert.equal(reasonCode(ai, flags), want, JSON.stringify(ai));
    if (want) assert.equal(isReasonCode(want), true, want);
  }
  // The same through parseClaudeResponse, the function that makes the raw reasons.
  const parsed = [
    [parseClaudeResponse({ error: "socket hang up" }), "request_failed"],
    [parseClaudeResponse({ statusCode: 401, body: { error: { type: "authentication_error", message: "invalid x-api-key" } } }), "http_401"],
    [parseClaudeResponse({ statusCode: 529, body: { error: { type: "overloaded_error" } } }), "http_529"],
    [parseClaudeResponse({ statusCode: 200, body: { stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] } }), "refusal"],
    [parseClaudeResponse({ statusCode: 200, body: { stop_reason: "max_tokens", content: [] } }), "stop_max_tokens"],
    [parseClaudeResponse({ statusCode: 200, body: { stop_reason: "pause_turn", content: [] } }), "stop_other"],
    [parseClaudeResponse({ statusCode: 200, body: { stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] } }), "bad_json"],
  ];
  for (const [ai, want] of parsed) assert.equal(reasonCode(ai, []), want, ai.reason);
  // Labels: both languages for every code, the HTTP status filled in.
  assert.deepEqual(reasonLabel("http_401"), ["chyba služby AI (HTTP 401)", "AI service error (HTTP 401)"]);
  assert.deepEqual(reasonLabel("daily_cap"), ["denní limit volání AI je vyčerpaný", "the daily AI limit is used up"]);
  assert.deepEqual(reasonLabel("filter_down"), ["filtr osobních údajů neodpověděl", "the personal-data filter did not answer"]);
  assert.deepEqual(reasonLabel("something"), ["jiná chyba AI", "another AI error"]);
  assert.deepEqual(reasonLabel("filter_down: version"), ["jiná chyba AI", "another AI error"]);
  assert.equal(isReasonCode("http_NNN"), false);
});

// Every sample lead through the rules path (ARES from the recorded fixtures), as leads.test.js does.
const root = new URL("../", import.meta.url);
const leads = JSON.parse(readFileSync(new URL("leads.json", root), "utf8"));
const fixDir = new URL("fixtures/ares/", root);
const fixtures = existsSync(fixDir)
  ? Object.fromEntries(readdirSync(fixDir).filter((f) => f.endsWith(".json")).map((f) => [f.replace(".json", ""), JSON.parse(readFileSync(new URL(f, fixDir), "utf8"))]))
  : {};
const closedIco = Object.values(fixtures).find((f) => f?.datumZaniku || f?.seznamRegistraci?.stavZdrojeVr === "ZANIKLY")?.ico;
const lookupAres = async (ico) => (fixtures[ico] ? { statusCode: 200, body: fixtures[ico] } : { statusCode: 404, body: { kod: "NENALEZENO" } });
const resolveIco = (ico) => (ico === "__CLOSED__" ? closedIco : ico === "__NOTFOUND__" ? "99999994" : ico);

/** A row as the Data Table stores it, turned into a receipt: it must be valid. */
const stored = (row, id = 7, createdAt = "2026-11-04T10:00:00.000Z") => rowToReceipt({ ...row, id, createdAt, updatedAt: createdAt });

/**
 * The personal text of a lead that must never reach a receipt: the fields, and their longer words (the receipt's own
 * codes excepted: the prompt-injection sample asks for "poptavka" in so many words).
 */
const CODES = new Set(["poptavka", "reklamace", "dotaz", "spam", "vysoka", "stredni", "nizka", "claude", "rules", ...CHECK_CODES]);
function personal(lead, ares) {
  return [lead.message, lead.name, lead.email, lead.ico, ares?.firm, ares?.seat]
    .filter((s) => typeof s === "string" && s.length >= 4)
    .flatMap((s) => [s, ...s.split(/\s+/).filter((w) => w.length >= 6 && !CODES.has(w))]);
}

test("receiptRow for every sample lead on the rules path: valid, allowlisted, no personal text", async () => {
  let rows = 0;
  for (const c of leads) {
    const raw = { ...c.input, ico: resolveIco(c.input.ico) };
    const done = await processLead(raw, { receivedAt: "2026-11-02T08:00:00.000Z", lookupAres });
    if (done.rejected) continue;
    const row = receiptRow(done, VERSIONS);
    rows++;
    assert.deepEqual(Object.keys(row), ["v", "path", "reason", "model", "fallback", "category", "priority", "checks", "ares_found", "prompt", "workflow"]);
    assert.equal(row.path, "rules");
    assert.equal(row.reason, "ai_off");
    assert.equal(row.prompt, "");
    assert.equal(row.model, "");
    assert.equal(row.fallback, false);
    assert.equal(row.category, done.triage.category);
    assert.equal(row.ares_found, done.ares.status === "found" || done.ares.status === "closed", c.id);
    for (const f of c.expect.flags || []) if (CHECK_CODES.includes(f)) assert.ok(row.checks.split(",").includes(f), `${c.id}: ${f}`);
    assert.equal(receiptError(stored(row)), "", `${c.id}: ${receiptError(stored(row))}`);
    // The values (the keys are the fixed column names).
    const text = Object.values(row).join("\n");
    for (const s of personal(done.lead, done.ares)) assert.ok(!text.includes(s), `${c.id}: "${s}" in ${text}`);
  }
  assert.ok(rows >= 9, `only ${rows} stored leads`);
});

test("receiptRow for Claude results: ok, server-side fallback, every failure, the daily cap", () => {
  const { lead, flags } = normalizeLead({ name: "Jana Nováková", email: "jana@firma.cz", ico: "27082440", message: "Dobrý den, poptáváme 200 sklenic. Jan Novák, Dlouhá 12", consent: true }, "2026-11-04T10:00:00.000Z");
  const ares = { status: "found", firm: "Sklárna Novák s.r.o.", seat: "Dlouhá 12, Praha", person: false, liquidation: false };
  const triage = { category: "poptavka", priority: "vysoka", summary: "Jan Novák chce 200 sklenic", language: "cs", reply_draft: "Dobrý den, Jan Novák" };
  const ok = { ok: true, triage, model: "claude-opus-5-5", fallbackRan: false };
  const cases = [
    [ok, [], { path: "claude", reason: "", model: "claude-opus-5-5", fallback: false, prompt: P }],
    [{ ...ok, fallbackRan: true, model: "claude-opus-5-5-fallback.2" }, [], { path: "claude", fallback: true, model: "claude-opus-5-5-fallback.2" }],
    [{ ...ok, model: "Claude Opus <b>" }, [], { path: "claude", model: "unknown" }],
    [{ ...ok, model: "" }, [], { path: "claude", model: "unknown" }],
    [{ ok: false, reason: "http_401 authentication_error" }, [], { path: "rules", reason: "http_401", prompt: P, model: "" }],
    [{ ok: false, reason: "request_failed: connect ECONNREFUSED Jan Novák" }, [], { reason: "request_failed", prompt: P }],
    [{ ok: false, reason: "refusal cyber", model: "claude-opus-5-5", fallbackRan: true }, [], { reason: "refusal", model: "", fallback: false, prompt: P }],
    [{ ok: false, reason: "stop_max_tokens" }, [], { reason: "stop_max_tokens", prompt: P }],
    [{ ok: false, reason: "bad_json" }, [], { reason: "bad_json", prompt: P }],
    [null, ["ai_daily_cap"], { reason: "daily_cap", prompt: "" }],
    [null, [], { reason: "ai_off", prompt: "" }],
    // The filter failed, so no request reached Claude: no prompt version, like ai_off and daily_cap.
    [{ ok: false, reason: "filter_down: request_failed" }, [], { path: "rules", reason: "filter_down", prompt: "", model: "", fallback: false }],
    [{ ok: false, reason: "filter_down: version" }, [], { path: "rules", reason: "filter_down", prompt: "", model: "", fallback: false }],
  ];
  for (const [ai, extraFlags, want] of cases) {
    const done = finishLead({ lead, flags: [...flags, ...extraFlags], ares, ai });
    const row = receiptRow(done, VERSIONS);
    for (const [k, v] of Object.entries(want)) assert.equal(row[k], v, `${JSON.stringify(ai)}: ${k}`);
    assert.equal(receiptError(stored(row)), "", `${JSON.stringify(ai)}: ${receiptError(stored(row))}`);
    const text = Object.values(row).join("\n");
    for (const s of [...personal(lead, ares), "Novák", "ECONNREFUSED", "cyber", "authentication_error", "Claude Opus", "filter_down:", "version"]) assert.ok(!text.includes(s), `"${s}" in ${text}`);
  }
  // A run the filter stopped needs no prompt version in the config, just as ai_off does.
  assert.equal(receiptRow(finishLead({ lead, flags, ares, ai: { ok: false, reason: "filter_down: version" } }), { workflow: W }).prompt, "");
  // Unknown category or priority (cannot come from finishLead) still give a valid row.
  const odd = receiptRow({ source: "rules", ai: { ok: false, reason: "ai_off" }, flags: ["ico_invalid", "message_truncated", "ico_invalid", "x"], triage: { category: "?", priority: "<b>" }, ares: {} }, VERSIONS);
  assert.equal(odd.checks, "ico_invalid,message_truncated");
  assert.equal(receiptError(stored(odd)), "");
  // A config without the build's versions fails the run instead of storing a receipt the seal would reject.
  assert.throws(() => receiptRow(finishLead({ lead, flags, ares, ai: null }), {}), /versions\.workflow/);
  assert.throws(() => receiptRow(finishLead({ lead, flags, ares, ai: ok }), { workflow: W }), /versions\.prompt/);
});

test("receiptError: each rule of section 4.2", () => {
  const good = stored({ v: 1, path: "claude", reason: "", model: "claude-haiku-5-5", fallback: false, category: "dotaz", priority: "nizka", checks: "ico_missing,name_missing", ares_found: false, prompt: P, workflow: W });
  assert.equal(receiptError(good), "");
  assert.equal(receiptError(good, "2026-11-04"), "");
  assert.equal(receiptError(good, "2026-11-05"), "t");
  const broken = [
    [{ v: 2 }, "v"], [{ v: "1" }, "v"], [{ n: 0 }, "n"], [{ n: 1.5 }, "n"], [{ n: "7" }, "n"], [{ t: "2026-11-04T10:00:00Z" }, "t"],
    [{ path: "ai" }, "path"], [{ reason: "ai_off" }, "reason"], [{ model: "" }, "model"], [{ model: "Claude" }, "model"],
    [{ fallback: "false" }, "fallback"], [{ category: "Poptávka" }, "category"], [{ priority: "high" }, "priority"],
    [{ checks: ["name_missing", "ico_missing"] }, "checks"], [{ checks: ["ico_missing", "ico_missing"] }, "checks"],
    [{ checks: ["firm_closed"] }, "checks"], [{ checks: "ico_missing" }, "checks"], [{ ares_found: 1 }, "ares_found"],
    [{ prompt: "" }, "prompt"], [{ prompt: P.toUpperCase() }, "prompt"], [{ workflow: "" }, "workflow"],
  ];
  for (const [change, field] of broken) assert.equal(receiptError({ ...good, ...change }), field, JSON.stringify(change));
  assert.equal(receiptError({ ...good, extra: 1 }), "keys");
  const { t, ...noT } = good;
  assert.equal(receiptError(noT), "keys");
  // The rules path: a reason code, no model, no fallback, and a prompt version only when a request was sent.
  const rules = { ...good, path: "rules", model: "", reason: "ai_off", prompt: "" };
  assert.equal(receiptError(rules), "");
  assert.equal(receiptError({ ...rules, reason: "daily_cap" }), "");
  assert.equal(receiptError({ ...rules, reason: "http_429" }), "prompt");
  assert.equal(receiptError({ ...rules, reason: "http_429", prompt: P }), "");
  assert.equal(receiptError({ ...rules, prompt: P }), "prompt");
  assert.equal(receiptError({ ...rules, fallback: true }), "fallback");
  assert.equal(receiptError({ ...rules, model: "claude-haiku-5-5" }), "model");
  assert.equal(receiptError({ ...rules, reason: "http_NNN", prompt: P }), "reason");
  // filter_down: no request was sent, so no prompt version (DESIGN-SHIELD.md 4.6).
  assert.equal(receiptError({ ...rules, reason: "filter_down" }), "");
  assert.equal(receiptError({ ...rules, reason: "filter_down", prompt: P }), "prompt");
  assert.equal(receiptError({ ...good, reason: "filter_down" }), "reason");
  assert.equal(receiptError({ ...rules, reason: "filter_down: version" }), "reason");
  // Null in a string column reads as "", in a boolean column it stays null and fails.
  assert.equal(rowToReceipt({ reason: null }).reason, "");
  assert.equal(rowToReceipt({ fallback: null }).fallback, null);
  assert.equal(rowToReceipt({ checks: null }).checks.length, 0);
});

// The reason codes live in four places that deploy together: receipts.js and receipt.js (n8n), overeni-core.js and
// overeni.js (the /overeni page) and demo-seal.py (the cron job). A code or a no-prompt rule added in one place only
// would make the seal and the page disagree about a receipt, so this holds the other three to REASON_CODES and
// UNSENT_REASONS. The page's labels and the Python lists are read from their files; test_seal.py checks the Python
// side's behaviour the same way.
test("reason codes: receipts.js, receipt.js, overeni-core.js, overeni.js and demo-seal.py agree", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.deepEqual(Object.keys(REASON_LABELS), REASON_CODES, "one label per code, in the same order");
  assert.equal(REASON_CODES.at(-1), "other", "other stays the last code");
  for (const code of UNSENT_REASONS) assert.ok(REASON_CODES.includes(code), `${code} is not a reason code`);
  const named = REASON_CODES.filter((c) => c !== "http_NNN");
  const unsent = new Set(UNSENT_REASONS);
  const rules = stored({ v: 1, path: "rules", reason: "ai_off", model: "", fallback: false, category: "dotaz", priority: "nizka", checks: "", ares_found: false, prompt: "", workflow: W });
  // A raw ai.reason (and flags) that receipt.js maps to each code; http_NNN stands as http_529.
  const raw = {
    daily_cap: [null, ["ai_daily_cap"]],
    http_529: [{ ok: false, reason: "http_529 overloaded_error" }, []],
    filter_down: [{ ok: false, reason: "filter_down: request_failed" }, []],
    other: [{ ok: false, reason: "something new" }, []],
  };
  for (const code of REASON_CODES.map((c) => (c === "http_NNN" ? "http_529" : c))) {
    const [ai, flags] = raw[code] || [{ ok: false, reason: code }, []];
    // receipt.js: the code, and a prompt version exactly when a request was sent.
    assert.equal(reasonCode(ai, flags), code);
    const row = receiptRow({ source: "rules", ai, flags, triage: {}, ares: {} }, VERSIONS);
    assert.equal(row.reason, code);
    assert.equal(row.prompt, unsent.has(code) ? "" : P, `${code}: prompt`);
    // receipts.js and the browser copy: the same verdict with the right prompt and with the wrong one.
    const right = { ...rules, reason: code, prompt: row.prompt };
    const wrong = { ...rules, reason: code, prompt: row.prompt ? "" : P };
    assert.equal(receiptError(right), "", code);
    assert.equal(receiptError(wrong), "prompt", code);
    assert.equal(core.receiptError(right), "", `overeni-core.js: ${code}`);
    assert.equal(core.receiptError(wrong), "prompt", `overeni-core.js: ${code}`);
    assert.equal(core.isReason(code), true, `overeni-core.js: ${code}`);
  }
  for (const bad of ["http_NNN", "filter_down: version", "Filter_down", "x"]) {
    assert.equal(isReasonCode(bad), false, bad);
    assert.equal(core.isReason(bad), false, `overeni-core.js: ${bad}`);
  }
  // overeni-core.js: its lists, so a code added there only fails too.
  assert.deepEqual(core.REASONS, named, "overeni-core.js REASONS");
  assert.deepEqual(core.UNSENT, UNSENT_REASONS, "overeni-core.js UNSENT");
  // overeni.js: the page's labels, word for word (the HTTP label is built from the status there).
  const page = read("../../server/www/overeni.js");
  const block = /^const REASON = (\{[\s\S]*?\n\});$/m.exec(page);
  assert.ok(block, "overeni.js: no `const REASON = {...};` block");
  const labels = JSON.parse(JSON.stringify(runInNewContext(`(${block[1]})`)));
  assert.deepEqual(Object.keys(labels), named, "overeni.js REASON keys");
  for (const code of named) assert.deepEqual(labels[code], REASON_LABELS[code], `overeni.js label of ${code}`);
  for (const label of REASON_LABELS.http_NNN) assert.ok(page.includes(label.replace("NNN", "${http[1]}")), `overeni.js: ${label}`);
  // demo-seal.py: REASON_RE's alternatives in the same order, and the no-prompt tuple its receipt check uses.
  const seal = read("../../server/overeni/demo-seal.py");
  const re = /^REASON_RE = re\.compile\(((?:\s*r"[^"]*")+), re\.ASCII\)$/m.exec(seal);
  assert.ok(re, "demo-seal.py: no REASON_RE");
  const alternatives = [...re[1].matchAll(/r"([^"]*)"/g)].map((m) => m[1]).join("").split("|");
  assert.deepEqual(alternatives, REASON_CODES.map((c) => (c === "http_NNN" ? "http_[1-5][0-9][0-9]" : c)), "demo-seal.py REASON_RE");
  const tuple = /^UNSENT_REASONS = \(([^)]*)\)$/m.exec(seal);
  assert.ok(tuple, "demo-seal.py: no UNSENT_REASONS");
  assert.deepEqual(tuple[1].split(",").map((s) => s.trim()).filter(Boolean).map((s) => JSON.parse(s)), UNSENT_REASONS, "demo-seal.py UNSENT_REASONS");
  assert.match(seal, /^ {4}needs_prompt = path == "claude" or r\["reason"\] not in UNSENT_REASONS$/m, "demo-seal.py needs_prompt");
});

// DESIGN-RECEIPTS.md 4.3 is the table both implementers copy, so it holds every code with the labels the code shows.
// Every way the filter can fail ends in the one code filter_down, so its row names each of them: a reader of the
// table must be able to tell that a failed leak check or an error status from the service lands there too.
const FILTER_FAILURES = ["request_failed", "http_NNN", "bad_answer", "version", "leak_check"]; // DESIGN-SHIELD.md 4.6
test("DESIGN-RECEIPTS.md 4.3: one row per reason code with its labels, and filter_down names every filter failure", () => {
  const doc = readFileSync(new URL("../../DESIGN-RECEIPTS.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const section = /^### 4\.3 [^\n]*\n([\s\S]*?)^### /m.exec(doc);
  assert.ok(section, "DESIGN-RECEIPTS.md: no section 4.3");
  const rows = section[1].split("\n").filter((l) => l.startsWith("| `")).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
  const code = (cell) => cell.replace(/^`|`$/g, "");
  assert.deepEqual(rows.map((r) => code(r[0])), REASON_CODES, "the table's codes, in REASON_CODES order");
  for (const [c, , cs, en] of rows) assert.deepEqual([cs, en], REASON_LABELS[code(c)], `labels of ${c}`);
  const when = rows.find((r) => code(r[0]) === "filter_down")[1];
  for (const failure of FILTER_FAILURES) assert.ok(when.includes(`\`${failure}\``), `the filter_down row does not name ${failure}`);
  assert.match(when, /no request to Claude was sent/);
  // The no-prompt paragraph names exactly the unsent reasons.
  const unsent = section[1].split("\n\n").find((p) => p.includes("`UNSENT_REASONS`"));
  assert.ok(unsent, "section 4.3 does not name UNSENT_REASONS");
  assert.deepEqual([...unsent.split("sent no Messages API request")[0].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]), UNSENT_REASONS);
});
