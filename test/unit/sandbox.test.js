import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { nodeCode } from "../../scripts/inline.js";
import { ROOT } from "../../scripts/env.js";
import { receiptRow } from "../../src/logic/receipt.js";
import { checkSealRequest, sealDay } from "../../src/logic/seal.js";
import { visitorPage } from "../../src/logic/visitor.js";
import { finishLead } from "../../src/logic/pipeline.js";
import { normalizeLead } from "../../src/logic/normalize.js";
import { ZERO_ROOT } from "../../src/logic/receipts.js";
import { cleanupPlan, sheetRowFor, sheetsAlert } from "../../src/logic/sheets.js";
import { salesforceAlert, salesforceLead } from "../../src/logic/salesforce.js";
import { claudeHeaders, claudeRequest, FALLBACK_BETA, triageSystem, TRIAGE_SYSTEM } from "../../src/logic/claude.js";
import { hideRequest, restoreRequest } from "../../src/logic/shield.js";

// The receipt and seal Code nodes run inside n8n's task runner, not in plain Node: its vm context patches
// Object.getPrototypeOf and Reflect.getPrototypeOf to return {}, turns Object.defineProperty into a no-op, freezes the
// built-in constructors, and gets its input items from outside the context, so `instanceof Array` is false for them.
// These tests run the built code of each node the same way, with the preamble taken from the installed
// @n8n/task-runner, and compare the result with a plain call of the same logic.

const require = createRequire(import.meta.url);
const { JsTaskRunner } = require(join(ROOT, "node_modules", "@n8n", "task-runner", "dist", "js-task-runner", "js-task-runner.js"));
const wrap = (code) => JsTaskRunner.prototype.createVmExecutableCode.call({}, code);

const V = JSON.parse(readFileSync(new URL("../fixtures/receipts/vectors.json", import.meta.url), "utf8"));
const VERSIONS = { prompt: V.P, workflow: V.W };

/**
 * Runs code (or the built code of src/nodes/<file>) like the runner: items and $() data come from this realm.
 * `known` (the node names of a built workflow) makes $() throw like n8n's for a node the build does not have, even
 * for .isExecuted; an existing node that has not run throws only when its items are read. `runIndex` is $runIndex.
 */
async function run(fileOrCode, { nodes = {}, input = [], args = null, runIndex = 0, known = null } = {}) {
  const item = (name) => {
    if (known && !known.has(name)) throw new Error(`Referenced node doesn't exist (${name})`);
    const items = nodes[name];
    const ran = () => {
      if (items === undefined) throw new Error(`Node '${name}' hasn't been executed`);
      return items;
    };
    return { isExecuted: items !== undefined, first: () => ran()[0], last: () => ran()[ran().length - 1], all: () => ran() };
  };
  const $input = { first: () => input[0], last: () => input[input.length - 1], all: () => input };
  const context = vm.createContext(
    {
      __isExecutionContext: true,
      Buffer, setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate, btoa, atob,
      TextDecoder, TextDecoderStream, TextEncoder, TextEncoderStream, FormData,
      $: item, $input, $json: input[0]?.json, $runIndex: runIndex, items: input, console,
    },
    { codeGeneration: { strings: false, wasm: false } }, // the runner starts with --disallow-code-generation-from-strings
  );
  const code = fileOrCode.endsWith(".js") ? nodeCode(fileOrCode, ROOT, args) : fileOrCode;
  vm.runInContext(wrap(code), context, { timeout: 10000 });
  return JSON.parse(JSON.stringify(await context.module.exports));
}
const plain = (x) => JSON.parse(JSON.stringify(x));

test("the harness reproduces the runner's traps", async () => {
  const [{ json }] = await run(
    "return [{ json: { proto: Object.getPrototypeOf({}) === Object.prototype, inst: $input.all() instanceof Array, isArray: Array.isArray($input.all()), dp: (() => { const o = {}; Object.defineProperty(o, 'x', { value: 1 }); return o.x === 1; })() } }];",
    { input: [{ json: {} }] },
  );
  assert.deepEqual(json, { proto: false, inst: false, isArray: true, dp: false });
});

function finished(ai = null, extra = {}) {
  const { lead, flags } = normalizeLead({ name: "Jana Testová", email: "jana@example.com", ico: "", message: "Dobrý den, kolik stojí 40 váz?", consent: true }, "2026-11-04T10:00:00.000Z");
  const done = finishLead({ lead, flags, ares: { status: "skipped", firm: "", seat: "", person: false, liquidation: false }, ai });
  return { mode: "live", route: "local", output: "local", config: { aiEnabled: true, versions: VERSIONS }, ...done, ...extra };
}
const AI_OK = { ok: true, triage: { category: "poptavka", priority: "vysoka", summary: "40 váz", language: "cs", reply_draft: "Dobrý den" }, model: "claude-haiku-5-5", fallbackRan: false };

test("Účtenka (src/nodes/receipt.js) in the sandbox: the same row as a plain run", async () => {
  for (const done of [finished(), finished(AI_OK), finished({ ok: false, reason: "http_529 overloaded_error" }), finished(null, { flags: ["ico_missing", "ai_daily_cap"] })]) {
    const out = await run("receipt.js", { nodes: { "Dokonči": [{ json: done }] } });
    assert.deepEqual(out, [{ json: plain(receiptRow(done, VERSIONS)) }]);
  }
});

test("Výsledek testu (src/nodes/test-result.js) in the sandbox: receipt and aiEnabled, no settings", async () => {
  const done = { ...finished(), mode: "test", route: "test" };
  const [{ json }] = await run("test-result.js", { input: [{ json: done }] });
  assert.deepEqual(json.receipt, plain(receiptRow(done, VERSIONS)));
  assert.equal(json.aiEnabled, true);
  assert.ok(!("config" in json) && !("outbox" in json));
  const rejected = { mode: "test", config: { aiEnabled: false, versions: VERSIONS }, rejected: true, errors: ["consent_missing"], flags: [] };
  const [{ json: r }] = await run("test-result.js", { input: [{ json: rejected }] });
  assert.equal(r.receipt, null);
  assert.equal(r.aiEnabled, false);
});

test("Zkontroluj den (src/nodes/seal-check.js) in the sandbox: cron and test requests, 400 and 409", async () => {
  const cron = { body: { date: "2026-11-04", prev_root: ZERO_ROOT } };
  assert.deepEqual(await run("seal-check.js", { input: [{ json: cron }] }), [{ json: plain(checkSealRequest(cron.body, Date.now())) }]);
  const testBody = { date: "2026-11-04", prev_root: ZERO_ROOT, rows: V.days[0].rows, now: "2026-11-05T00:31:00.000Z" };
  assert.deepEqual(
    await run("seal-check.js", { input: [{ json: { body: testBody } }], nodes: { "Test (JSON)": [{ json: { body: testBody } }] } }),
    [{ json: plain(checkSealRequest(testBody, Date.parse(testBody.now), { test: true })) }],
  );
  // Rows and "now" in the body count only when the test webhook fired.
  const [{ json: early }] = await run("seal-check.js", { input: [{ json: { body: { ...testBody, date: "2099-01-01" } } }] });
  assert.equal(early.status, 409);
  const [{ json: tooSoon }] = await run("seal-check.js", { input: [{ json: { body: { ...testBody, now: "2026-11-05T00:29:00Z" } } }], nodes: { "Test (JSON)": [{}] } });
  assert.equal(tooSoon.status, 409);
  for (const body of ["text body", { date: "2026-02-30", prev_root: ZERO_ROOT }]) {
    const [{ json }] = await run("seal-check.js", { input: [{ json: { body } }] });
    assert.deepEqual(json, { ok: false, status: 400, body: { ok: false, error: "bad_request" } });
  }
});

test("Zapečeť den (src/nodes/seal.js) in the sandbox: every vector day, from the table read and from test rows", async () => {
  for (const d of V.days) {
    const req = checkSealRequest({ date: d.date, prev_root: d.prev_root, rows: d.rows }, Date.parse("2030-01-01T00:00:00Z"), { test: true });
    const want = plain(sealDay({ date: d.date, prevRoot: d.prev_root, rows: d.rows }));
    // From "Účtenky dne": each row one item, the {} of an empty read included, createdAt as an outer-realm Date.
    const items = (d.rows.length ? d.rows : [{}]).map((r) => ({ json: r.createdAt ? { ...r, createdAt: new Date(r.createdAt) } : r }));
    const fromTable = await run("seal.js", { input: items, nodes: { "Zkontroluj den": [{ json: { ...req, source: "table", rows: null } }], "Účtenky dne": items } });
    assert.equal(fromTable[0].json.body.day_file, d.day_file, d.date);
    assert.equal(fromTable[0].json.status, 200);
    // From the test webhook's rows.
    const fromTest = await run("seal.js", { input: [{ json: req }], nodes: { "Zkontroluj den": [{ json: req }] } });
    assert.deepEqual(fromTest, [{ json: want }]);
  }
});

test("Text pro návštěvníka (src/nodes/visitor.js) in the sandbox: the box, UTC date and time", async () => {
  const done = finished(AI_OK);
  const receipt = { ...receiptRow(done, VERSIONS), id: 17, createdAt: "2026-11-04T23:03:12.345Z", updatedAt: "2026-11-04T23:03:12.345Z" };
  const out = await run("visitor.js", { nodes: { "Dokonči": [{ json: done }], "Zapiš účtenku": [{ json: receipt }] } });
  assert.deepEqual(out, [{ json: plain(visitorPage(done, receipt)) }]);
  // 23:03 UTC is already 5 November in Prague: the box keeps the UTC day in both time zones.
  assert.ok(out[0].json.message.includes("č. 17, 4. 11. 2026 23:03:12 (UTC)"), out[0].json.message);
  assert.ok(out[0].json.message.includes('href="/overeni#u-2026-11-04-17"'));
  const rejected = await run("visitor.js", { nodes: { "Připrav poptávku": [{ json: { rejected: true, errors: ["message_missing"] } }] } });
  assert.ok(!rejected[0].json.message.includes("Rozhodnutí"));
});

// The Google Sheets copy (src/logic/sheets.js): one file per node kind, the sheet given as NODE.
test("Řádek (soukromý / veřejný list) (src/nodes/sheets-row.js) in the sandbox: the same rows as a plain run", async () => {
  for (const config of [{ publicDemo: false, versions: VERSIONS }, { publicDemo: true, siteUrl: "https://demo.example.com", versions: VERSIONS }]) {
    const done = { ...finished(AI_OK), config };
    const receipt = { ...receiptRow(done, VERSIONS), id: 41, createdAt: "2026-11-04T09:12:03.512Z" };
    const nodes = { "Dokonči": [{ json: done }], "Zapiš účtenku": [{ json: receipt }] };
    for (const sheet of ["private", "public"]) {
      const out = await run("sheets-row.js", { nodes, input: [{ json: receipt }], args: { sheet } });
      assert.deepEqual(out, [{ json: plain(sheetRowFor(sheet, done, receipt)) }], `${sheet} ${config.publicDemo}`);
    }
  }
});

test("Upozornění (src/nodes/sheets-error.js) in the sandbox: the alert row, no value of the lead", async () => {
  for (const publicDemo of [false, true]) {
    const done = { ...finished(AI_OK), config: { teamEmail: "tym@example.com", publicDemo, versions: VERSIONS } };
    const receipt = { ...receiptRow(done, VERSIONS), id: 41, createdAt: "2026-11-04T09:12:03.512Z" };
    const row = sheetRowFor("private", done, receipt);
    for (const error of [{ message: "The caller does not have permission" }, undefined]) {
      const before = Date.now();
      const [{ json }] = await run("sheets-error.js", { nodes: { "Dokonči": [{ json: done }], "Zapiš účtenku": [{ json: receipt }] }, input: [{ json: row, error }], args: { sheet: "public" } });
      const want = sheetsAlert("public", { receipt, error, teamEmail: "tym@example.com", nowMs: Date.parse(json.prijato), publicDemo });
      assert.deepEqual(json, plain(want));
      assert.equal(json.text.includes("návštěvník viděl výsledek"), publicDemo);
      assert.ok(Date.parse(json.prijato) >= before - 1000);
      for (const s of ["Jana", "jana@example.com", "40 váz"]) assert.ok(!JSON.stringify(json).includes(s), s);
    }
  }
});

// The Salesforce record (src/logic/salesforce.js).
test("Lead pro Salesforce (src/nodes/salesforce-lead.js) in the sandbox: the same Lead as a plain run", async () => {
  for (const ares of [{ status: "skipped", firm: "", seat: "", person: false, liquidation: false }, { status: "found", firm: "Alza.cz a.s.", seat: "Praha 7", person: false, liquidation: false }]) {
    const done = { ...finished(AI_OK), ares, config: { salesforceEnabled: true, versions: VERSIONS } };
    const receipt = { ...receiptRow(done, VERSIONS), id: 41, createdAt: "2026-11-04T09:12:03.512Z" };
    const out = await run("salesforce-lead.js", { nodes: { "Dokonči": [{ json: done }], "Zapiš účtenku": [{ json: receipt }] }, input: [{ json: receipt }] });
    assert.deepEqual(out, [{ json: plain(salesforceLead(done, receipt)) }], ares.status);
  }
});

test("Upozornění (Salesforce) (src/nodes/salesforce-error.js) in the sandbox: the alert row, no value of the lead", async () => {
  const done = { ...finished(AI_OK), config: { teamEmail: "tym@example.com", salesforceEnabled: true, versions: VERSIONS } };
  const receipt = { ...receiptRow(done, VERSIONS), id: 41, createdAt: "2026-11-04T09:12:03.512Z" };
  const lead = salesforceLead(done, receipt);
  const cases = [
    { json: { ...lead, error: "Bad request", description: "No such column", httpCode: "400", errorCode: "INVALID_FIELD", fields: null }, error: { message: "Bad request", description: "No such column" } },
    { json: { ...lead, error: "Cannot read properties of undefined (reading 'instance_url')", description: null, httpCode: null, errorCode: null, fields: null } },
  ];
  for (const item of cases) {
    const before = Date.now();
    const [{ json }] = await run("salesforce-error.js", { nodes: { "Dokonči": [{ json: done }], "Zapiš účtenku": [{ json: receipt }] }, input: [item] });
    assert.deepEqual(json, plain(salesforceAlert({ receipt, error: item.error, json: item.json, teamEmail: "tym@example.com", nowMs: Date.parse(json.prijato) })));
    assert.ok(Date.parse(json.prijato) >= before - 1000);
    for (const s of ["Jana", "jana@example.com", "40 váz", "Poptávka č. 41"]) assert.ok(!JSON.stringify(json).includes(s), s);
  }
});

test("Staré řádky and Hlášení (src/nodes/sheets-clean.js, sheets-report.js) in the sandbox", async () => {
  const now = Date.now();
  const iso = (hoursAgo) => new Date(now - hoursAgo * 3600000).toISOString();
  const items = [
    { json: { row_number: 2, "Přijato": iso(200), "Účtenka": 1 } },
    { json: { row_number: 3, "Přijato": iso(190), "Účtenka": 2 } },
    { json: { row_number: 4, "Přijato": iso(2), "Účtenka": 3 } },
    { json: { row_number: 5, "Přijato": "včera", "Účtenka": 4 } },
    { json: { row_number: 6, "Přijato": iso(170), "Účtenka": 5 } },
  ];
  const ranges = await run("sheets-clean.js", { input: items, args: { sheet: "private" } });
  assert.deepEqual(ranges, [{ json: { start: 6, count: 1 } }, { json: { start: 2, count: 2 } }]);
  assert.deepEqual(ranges.map((r) => r.json), cleanupPlan(items, { sheet: "private", nowMs: now }).ranges);
  await assert.rejects(run("sheets-report.js", { input: items, args: { sheet: "private" } }), /1 řádek zůstává v listu, protože ve sloupci „Přijato“ nemá čitelný čas nebo má čas v budoucnosti \(řádek 5\)/);
  assert.deepEqual(await run("sheets-report.js", { input: items.filter((i) => i.json.row_number !== 5), args: { sheet: "private" } }), []);
  assert.deepEqual(await run("sheets-clean.js", { input: [{ json: {} }], args: { sheet: "public" } }), []);
  assert.deepEqual(await run("sheets-report.js", { input: [{ json: {} }], args: { sheet: "public" } }), []);
});

// --- the personal-data filter (DESIGN-SHIELD.md 4.1 and 4.10, review points 3 and 4) ---------------------------------
// These run the Code nodes as scripts/build.js wrote them into 1-prijem.json: the filter build (--test, filter on) and
// the public build (filter off, so its filter nodes do not exist and naming one fails the run in n8n). Each build goes
// to its own folder under test/out/, apart from build.test.js's, because the test files run in parallel.

const BUILT = "test/out/unit-sandbox";
let builtFlows = null;
function built(variant) {
  if (!builtFlows) {
    builtFlows = {};
    for (const [name, flags] of [["filter", ["--test"]], ["public", ["--public"]]]) {
      const out = `${BUILT}/${name}`;
      rmSync(join(ROOT, out), { recursive: true, force: true });
      execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...flags, "--out", out], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
      builtFlows[name] = JSON.parse(readFileSync(join(ROOT, out, "1-prijem.json"), "utf8"));
    }
  }
  const flow = builtFlows[variant];
  const known = new Set(flow.nodes.map((n) => n.name));
  const code = (name) => {
    const node = flow.nodes.find((n) => n.name === name);
    assert.ok(node, `${variant} build has no node "${name}"`);
    return node.parameters.jsCode;
  };
  return { code, known };
}

const FILTER_NODES = ["Skryj osobní údaje", "Výsledek skrytí", "Skryto?", "Claude odpověděl?", "Vrať údaje", "Výsledek vrácení"];
const FILTER = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter;
// A made-up lead and what the filter would make of it. RAW_DETAILS must never reach a Claude request of the filter build.
const RAW = "Dobrý den, jmenuji se Radka Pokusná, volejte na 602 111 333. Prosím o nabídku na 40 váz do pátku.";
const HIDDEN = "Dobrý den, jmenuji se [jméno A], volejte na [telefon B]. Prosím o nabídku na 40 váz do pátku.";
const HELD = { "[jméno A]": "Radka Pokusná", "[telefon B]": "602 111 333" };
const RAW_DETAILS = ["Radka", "Pokusná", "602 111 333", "radka.pokusna@example.com"];
const SKIPPED = { status: "skipped", firm: "", seat: "", person: false, liquidation: false, legalForm: "", founded: "", closed: "", dic: "" };

/** The item of "Výsledek ARES": the lead with its settings, as "Připrav AI" and "Dokonči" read it. */
function aresItem({ contact = true, ...config } = {}) {
  const raw = { name: "Radka Pokusná", email: "radka.pokusna@example.com", ico: "", message: RAW, consent: true };
  const { lead, flags } = normalizeLead(raw, "2026-11-09T10:00:00.000Z", { contact });
  return {
    mode: "test",
    config: { company: "Demo s.r.o.", teamEmail: "tym@example.com", aiEnabled: true, model: "claude-opus-5-5", serverFallback: true, versions: { ...VERSIONS, filter: FILTER }, ...config },
    lead,
    flags,
    ares: SKIPPED,
  };
}

// The Claude node's full responses (neverError): a rate limit, the refused beta header, a network error, an answer.
const R429 = { statusCode: 429, headers: { "retry-after": "1" }, body: { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } } };
const RBETA = { statusCode: 400, headers: {}, body: { type: "error", error: { type: "invalid_request_error", message: `Unexpected value(s) \`${FALLBACK_BETA}\` for the \`anthropic-beta\` header.` } } };
const RNET = { error: { message: "read ECONNRESET" } };
const answer = (triage) => ({ statusCode: 200, headers: { "request-id": "req_sandbox" }, body: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(triage) }], usage: { input_tokens: 1, output_tokens: 1 } } });
const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

/** The request a retry would send is byte for byte `request` (and its headers `headers`). */
function sameRequest(out, request, headers, what) {
  assert.equal(JSON.stringify(out.anthropicRequest), JSON.stringify(request), what);
  assert.equal(JSON.stringify(out.anthropicHeaders), JSON.stringify(headers), what);
}

test("the harness: $() of a node the build does not have throws, as in n8n", async () => {
  const { known } = built("public");
  for (const name of FILTER_NODES) assert.ok(!known.has(name), `the public build has "${name}"`);
  for (const name of FILTER_NODES) assert.ok(built("filter").known.has(name), `the filter build lacks "${name}"`);
  await assert.rejects(run("return [{ json: { x: $('Výsledek skrytí').isExecuted } }];", { known }), /Referenced node doesn't exist/);
  await assert.rejects(run("return [{ json: $('Připrav AI').first().json }];", { known }), /hasn't been executed/);
  assert.deepEqual(await run("return [{ json: { x: $('Připrav AI').isExecuted } }];", { known }), [{ json: { x: false } }]);
  // The guard matters: the same file with NODE.shield true would fail every run of the public build.
  await assert.rejects(run(nodeCode("finish.js", ROOT, { shield: true }), { nodes: { "Výsledek ARES": [{ json: aresItem({ contact: false }) }] }, known }), /Referenced node doesn't exist/);
});

test("filter build in the sandbox: Výsledek skrytí builds the request from the hidden text, and Vyhodnoť AI retries it unchanged", async () => {
  const { code, known } = built("filter");
  // The built nodes are the shared files with NODE = { shield: true }.
  for (const [name, file] of [["Připrav AI", "ai-prepare.js"], ["Výsledek skrytí", "shield-hidden.js"], ["Vyhodnoť AI", "ai-evaluate.js"], ["Výsledek vrácení", "shield-restored.js"], ["Dokonči", "finish.js"]]) {
    assert.equal(code(name), nodeCode(file, ROOT, { shield: true }), name);
  }
  const lead = aresItem();
  const [prep] = await run(code("Připrav AI"), { input: [{ json: lead }], known });
  assert.deepEqual(prep.json, { hideRequest: plain(hideRequest(RAW)) }, "Připrav AI sends nothing towards Claude");
  const hideRes = { statusCode: 200, headers: {}, body: { v: 1, lang: "cs", text: HIDDEN, held: HELD, kinds: ["name", "phone"], filter: FILTER } };
  const [hidden] = await run(code("Výsledek skrytí"), { input: [{ json: hideRes }], nodes: { "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] }, known });
  const first = hidden.json;
  assert.equal(first.ok, true);
  assert.deepEqual(first.anthropicRequest, plain(claudeRequest({ message: HIDDEN }, SKIPPED, { model: "claude-opus-5-5", fallbacks: true, system: triageSystem({ shield: true }) })));
  assert.equal(first.anthropicRequest.messages[0].content, `IČO: neuvedeno\n\n<inquiry>\n${HIDDEN}\n</inquiry>`);
  assert.equal(first.anthropicRequest.fallbacks, "default");
  assert.deepEqual(first.anthropicHeaders, plain(claudeHeaders({ fallbacks: true })));
  assert.deepEqual(first.shield, { lang: "cs", held: HELD, kinds: ["name", "phone"], count: 2, code: "" });
  for (const d of RAW_DETAILS) assert.ok(!JSON.stringify(first.anthropicRequest).includes(d), d);

  // The raw lead is there for the node to find ("Výsledek ARES", "Připrav AI"): a retry rebuilt from it would show.
  const nodes = { "Výsledek skrytí": [hidden], "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] };
  const evaluate = (res, runIndex = 0, waited = null) => run(code("Vyhodnoť AI"), { input: [{ json: res }], nodes: waited ? { ...nodes, "Počkej": [waited] } : nodes, runIndex, known });
  const holdsHidden = (out, what) => {
    const body = JSON.stringify(out.anthropicRequest);
    assert.ok(body.includes(HIDDEN), what);
    for (const d of RAW_DETAILS) assert.ok(!body.includes(d), `${what}: ${d}`);
  };

  // A 429 and then a network error: each retry is the first request exactly, fallbacks and beta header included.
  const [r1] = await evaluate(R429);
  assert.deepEqual([r1.json.retry, r1.json.waitSeconds, r1.json.attempt, r1.json.fallbacks], [true, 1, 1, true]);
  sameRequest(r1.json, first.anthropicRequest, first.anthropicHeaders, "429");
  holdsHidden(r1.json, "429");
  const [r2] = await evaluate(RNET, 1, r1);
  assert.deepEqual([r2.json.retry, r2.json.fallbacks], [true, true]);
  sameRequest(r2.json, first.anthropicRequest, first.anthropicHeaders, "network error after a 429");
  const [r3] = await evaluate(R429, 2, r2);
  assert.equal(r3.json.retry, false, "two retries at most");
  assert.ok(!("restoreRequest" in r3.json), "no restore without an answer");

  // The beta refused: the same request without the fallbacks field and without the beta header, and it stays so.
  const [b1] = await evaluate(RBETA);
  assert.deepEqual([b1.json.retry, b1.json.waitSeconds, b1.json.fallbacks], [true, 0, false]);
  sameRequest(b1.json, without(first.anthropicRequest, "fallbacks"), without(first.anthropicHeaders, "anthropic-beta"), "beta refused");
  holdsHidden(b1.json, "beta refused");
  const [b2] = await evaluate(R429, 1, b1);
  assert.deepEqual([b2.json.retry, b2.json.fallbacks], [true, false]);
  sameRequest(b2.json, without(first.anthropicRequest, "fallbacks"), without(first.anthropicHeaders, "anthropic-beta"), "429 after the beta step");
  holdsHidden(b2.json, "429 after the beta step");

  // An answer: no retry, and the restore request for "Vrať údaje" from the hide's held map.
  const triage = { category: "poptavka", priority: "stredni", summary: "Zákaznice [jméno A] (tel. [telefon B]) chce nabídku na 40 váz.", language: "cs", reply_draft: "Dobrý den, [jméno A], zašleme Vám nabídku." };
  const [done] = await evaluate(answer(triage), 1, r1);
  assert.equal(done.json.retry, false);
  assert.equal(done.json.aiResult.ok, true);
  assert.deepEqual(done.json.restoreRequest, plain(restoreRequest(first.shield, triage)));
  assert.deepEqual(done.json.restoreRequest.held, HELD);

  // Výsledek vrácení, Dokonči and Výsledek testu after it: the summary by policy, the draft with markers.
  const restoreRes = {
    statusCode: 200,
    headers: {},
    body: {
      v: 1,
      values: { summary: "Zákaznice Radka Pokusná (tel. 602 111 333) chce nabídku na 40 váz.", reply_draft: "Dobrý den, (vynecháno), zašleme Vám nabídku." },
      leftover: { summary: false, reply_draft: false },
      kept: [],
      draft_removed: 1,
      filter: FILTER,
    },
  };
  const [back] = await run(code("Výsledek vrácení"), { input: [{ json: restoreRes }], nodes: { ...nodes, "Vyhodnoť AI": [done] }, known });
  assert.equal(back.json.aiResult.triage.summary, restoreRes.body.values.summary);
  assert.equal(back.json.aiResult.triage.reply_draft, "Dobrý den, (vynecháno), zašleme Vám nabídku.");
  assert.deepEqual(back.json.restore, { ok: true, code: "", leftover: false, draftRemoved: 1, flags: ["draft_standin_removed"] });
  const [fin] = await run(code("Dokonči"), { nodes: { ...nodes, "Vyhodnoť AI": [done], "Výsledek vrácení": [back] }, known });
  assert.equal(fin.json.source, "ai");
  assert.equal(fin.json.triage.summary, restoreRes.body.values.summary);
  assert.ok(fin.json.flags.includes("draft_standin_removed"), fin.json.flags.join(", "));
  assert.deepEqual(fin.json.shield, { called: true, ok: true, reason: "", kinds: ["name", "phone"], count: 2, leftover: false, draftRemoved: 1 });
  const [result] = await run(code("Výsledek testu"), { input: [fin], known });
  assert.deepEqual(result.json.shield, fin.json.shield);
  assert.deepEqual([result.json.receipt.path, result.json.receipt.prompt], ["claude", VERSIONS.prompt]);
});

test("filter build in the sandbox: an English lead, a failed restore and an empty held map end with markers and flags", async () => {
  const { code, known } = built("filter");
  /** Připrav AI, Výsledek skrytí, Vyhodnoť AI, Výsledek vrácení and Dokonči for one lead, as the workflow runs them. */
  async function chain({ message, hide, triage, restore }) {
    const base = aresItem();
    const lead = { ...base, lead: { ...base.lead, message } };
    const [prep] = await run(code("Připrav AI"), { input: [{ json: lead }], known });
    const hideRes = { statusCode: 200, headers: {}, body: { v: 1, filter: FILTER, ...hide } };
    const [hidden] = await run(code("Výsledek skrytí"), { input: [{ json: hideRes }], nodes: { "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] }, known });
    const nodes = { "Výsledek skrytí": [hidden], "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] };
    const [evaluated] = await run(code("Vyhodnoť AI"), { input: [{ json: answer(triage) }], nodes, known });
    const [back] = await run(code("Výsledek vrácení"), { input: [{ json: restore(evaluated.json.restoreRequest) }], nodes: { ...nodes, "Vyhodnoť AI": [evaluated] }, known });
    const [fin] = await run(code("Dokonči"), { nodes: { ...nodes, "Vyhodnoť AI": [evaluated], "Výsledek vrácení": [back] }, known });
    const [result] = await run(code("Výsledek testu"), { input: [fin], known });
    return { prep, evaluated, back, fin, result };
  }
  const restoreAnswer = (values, over = {}) => ({ statusCode: 200, headers: {}, body: { v: 1, values, leftover: { summary: false, reply_draft: false }, kept: [], draft_removed: 0, filter: FILTER, ...over } });

  // English, and the filter gone after the hide: Claude's category stands, the summary keeps its stand-ins, and the
  // draft gets the English marker for every stand-in, bracketed or not.
  const en = {
    message: "Hello, my name is John Example, please call me on 020 7946 0000 about 40 vases.",
    hide: { lang: "en", text: "Hello, my name is [name A], please call me on [phone B] about 40 vases.", held: { "[name A]": "John Example", "[phone B]": "020 7946 0000" }, kinds: ["name", "phone"] },
    triage: { category: "poptavka", priority: "stredni", summary: "Customer [name A] (phone [phone B]) wants 40 vases.", language: "en", reply_draft: "Dear [name A], we will call you on phone B." },
  };
  const down = await chain({ ...en, restore: () => ({ error: { message: "connect ECONNREFUSED 127.0.0.1:8077" } }) });
  assert.equal(down.prep.json.hideRequest.lang, "en");
  assert.equal(down.evaluated.json.restoreRequest.lang, "en");
  assert.equal(down.back.json.aiResult.triage.reply_draft, "Dear (left out), we will call you on (left out).");
  assert.equal(down.back.json.aiResult.triage.summary, en.triage.summary, "the summary keeps its stand-ins");
  assert.deepEqual(down.back.json.restore, { ok: false, code: "request_failed", leftover: false, draftRemoved: 2, flags: ["filter_restore_failed", "draft_standin_removed"] });
  assert.deepEqual([down.fin.json.source, down.fin.json.triage.category], ["ai", "poptavka"]);
  for (const flag of ["filter_restore_failed", "draft_standin_removed"]) assert.ok(down.fin.json.flags.includes(flag), flag);
  assert.equal(down.result.json.shield.reason, "restore_failed: request_failed");
  for (const d of ["John", "Example", "020 7946 0000"]) assert.ok(!JSON.stringify(down.fin.json.triage).includes(d), d);

  // English, restored, with a stand-in the service left in the draft: the JS step marks it in English.
  const missed = await chain({ ...en, restore: () => restoreAnswer({ summary: "Customer John Example (phone 020 7946 0000) wants 40 vases.", reply_draft: "Dear (left out), we will call you on phone B. Regards [Name Z]." }, { draft_removed: 1 }) });
  assert.equal(missed.back.json.aiResult.triage.reply_draft, "Dear (left out), we will call you on (left out). Regards (left out).");
  assert.deepEqual(missed.back.json.restore, { ok: true, code: "", leftover: false, draftRemoved: 3, flags: ["draft_standin_removed"] });

  // Nothing held: Vyhodnoť AI still asks for the restore, and an invented stand-in leaves the draft and flags the
  // summary, from the service's answer and from the JS check on every answer alike (review point 13).
  const quiet = {
    message: "Dobrý den, máte otevřeno i v sobotu?",
    hide: { lang: "cs", text: "Dobrý den, máte otevřeno i v sobotu?", held: {}, kinds: [] },
    triage: { category: "dotaz", priority: "nizka", summary: "Dotaz na sobotu, píše [jméno Z].", language: "cs", reply_draft: "Dobrý den, [jméno Z], v sobotu máme otevřeno." },
  };
  const values = { summary: quiet.triage.summary, reply_draft: "Dobrý den, (vynecháno), v sobotu máme otevřeno." };
  for (const [what, res] of [
    ["the service marked it", restoreAnswer(values, { leftover: { summary: true, reply_draft: false }, draft_removed: 1 })],
    ["the service missed it", restoreAnswer({ ...values, reply_draft: quiet.triage.reply_draft })],
  ]) {
    const out = await chain({ ...quiet, restore: (req) => (assert.deepEqual(req.held, {}, what), res) });
    assert.equal(out.back.json.aiResult.triage.reply_draft, values.reply_draft, what);
    assert.deepEqual(out.back.json.restore, { ok: true, code: "", leftover: true, draftRemoved: 1, flags: ["filter_leftover", "draft_standin_removed"] }, what);
    assert.deepEqual([out.result.json.shield.count, out.result.json.shield.leftover], [0, true], what);
  }
});

test("filter build in the sandbox: a failed hide sends nothing to Claude and ends as filter_down", async () => {
  const { code, known } = built("filter");
  const lead = aresItem();
  const [prep] = await run(code("Připrav AI"), { input: [{ json: lead }], known });
  const failures = [
    [{ error: { message: "connect ECONNREFUSED 127.0.0.1:8077" } }, "request_failed"],
    [{ statusCode: 503, headers: {}, body: { v: 1, error: "timeout" } }, "http_503"],
    [{ statusCode: 200, headers: {}, body: { v: 1, lang: "cs", text: HIDDEN, held: HELD, kinds: ["name", "phone"], filter: "0".repeat(64) } }, "version"],
    [{ statusCode: 200, headers: {}, body: { v: 1, lang: "cs", text: RAW, held: HELD, kinds: ["name", "phone"], filter: FILTER } }, "leak_check"],
  ];
  for (const [res, failure] of failures) {
    const [hidden] = await run(code("Výsledek skrytí"), { input: [{ json: res }], nodes: { "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] }, known });
    assert.deepEqual(hidden.json, { ok: false, ai: { ok: false, reason: `filter_down: ${failure}` }, shield: { lang: "cs", held: {}, kinds: [], count: 0, code: failure } }, failure);
    // "Skryto?" (false) goes straight to "Dokonči": neither "Vyhodnoť AI" nor "Výsledek vrácení" ran.
    const [fin] = await run(code("Dokonči"), { nodes: { "Výsledek ARES": [{ json: lead }], "Výsledek skrytí": [hidden] }, known });
    assert.equal(fin.json.source, "rules", failure);
    assert.ok(fin.json.flags.includes(`ai_fallback: filter_down: ${failure}`), fin.json.flags.join(", "));
    const [result] = await run(code("Výsledek testu"), { input: [fin], known });
    assert.deepEqual(result.json.shield, { called: true, ok: false, reason: failure, kinds: [], count: 0, leftover: false, draftRemoved: 0 });
    assert.deepEqual([result.json.receipt.path, result.json.receipt.reason, result.json.receipt.prompt], ["rules", "filter_down", ""]);
  }
});

test("public build in the sandbox (no filter): Připrav AI, Vyhodnoť AI, Dokonči and Výsledek testu name no missing node", async () => {
  const { code, known } = built("public");
  assert.equal(code("Vyhodnoť AI"), nodeCode("ai-evaluate.js", ROOT, { shield: false }));
  assert.equal(code("Dokonči"), nodeCode("finish.js", ROOT, { shield: false }));
  // The public lead has no name or e-mail; serverFallback on here so the beta step runs too.
  const lead = aresItem({ contact: false, publicDemo: true, model: "claude-haiku-5-5", versions: { ...VERSIONS, filter: "" } });
  const [prep] = await run(code("Připrav AI"), { input: [{ json: lead }], known });
  // Without the filter the request is today's: the message as typed and TRIAGE_SYSTEM byte for byte.
  assert.deepEqual(prep.json.anthropicRequest, plain(claudeRequest(lead.lead, SKIPPED, { model: "claude-haiku-5-5", fallbacks: true })));
  assert.equal(prep.json.anthropicRequest.system[0].text, TRIAGE_SYSTEM);
  const nodes = { "Připrav AI": [prep], "Výsledek ARES": [{ json: lead }] };
  const evaluate = (res, runIndex = 0, waited = null) => run(code("Vyhodnoť AI"), { input: [{ json: res }], nodes: waited ? { ...nodes, "Počkej": [waited] } : nodes, runIndex, known });
  const [r1] = await evaluate(R429);
  assert.equal(r1.json.retry, true);
  sameRequest(r1.json, prep.json.anthropicRequest, prep.json.anthropicHeaders, "429");
  const [b1] = await evaluate(RBETA);
  assert.deepEqual([b1.json.retry, b1.json.fallbacks], [true, false]);
  sameRequest(b1.json, without(prep.json.anthropicRequest, "fallbacks"), without(prep.json.anthropicHeaders, "anthropic-beta"), "beta refused");
  const [b2] = await evaluate(R429, 1, b1);
  sameRequest(b2.json, without(prep.json.anthropicRequest, "fallbacks"), without(prep.json.anthropicHeaders, "anthropic-beta"), "429 after the beta step");
  const triage = { category: "poptavka", priority: "stredni", summary: "Zákazník chce nabídku na 40 váz.", language: "cs", reply_draft: "Dobrý den, zašleme Vám nabídku." };
  const [done] = await evaluate(answer(triage), 1, r1);
  assert.equal(done.json.aiResult.ok, true);
  assert.ok(!("restoreRequest" in done.json), "no restore without the filter");
  // Dokonči with Claude's answer and with the AI off (no "Vyhodnoť AI" run): the same result as a plain run.
  const plainDone = (ai) => plain({
    mode: "test",
    route: "test",
    output: lead.config.output,
    config: lead.config,
    ...finishLead({ lead: lead.lead, flags: lead.flags, ares: lead.ares, ai }, { company: lead.config.company, teamEmail: lead.config.teamEmail, hidePersons: true }),
  });
  for (const [what, extra, ai] of [["Claude", { "Vyhodnoť AI": [done] }, done.json.aiResult], ["AI off", {}, null]]) {
    const [fin] = await run(code("Dokonči"), { nodes: { ...nodes, ...extra }, known });
    assert.deepEqual(fin.json, plainDone(ai), what);
    assert.ok(!("shield" in fin.json), what);
    const [result] = await run(code("Výsledek testu"), { input: [fin], known });
    assert.deepEqual(result.json.shield, { called: false, ok: false, reason: "", kinds: [], count: 0, leftover: false, draftRemoved: 0 }, what);
    assert.equal(result.json.receipt.path, ai ? "claude" : "rules", what);
  }
});
