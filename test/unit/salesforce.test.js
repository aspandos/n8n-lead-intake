import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { SALESFORCE_CREDENTIAL, SALESFORCE_FAIL_FIELD, salesforceGateOf, salesforceProblems } from "../../scripts/salesforce-gate.js";
import { finishLead } from "../../src/logic/pipeline.js";
import { normalizeLead } from "../../src/logic/normalize.js";
import { receiptRow } from "../../src/logic/receipt.js";
import {
  SALESFORCE_FIELDS, SALESFORCE_NO_COMPANY, SALESFORCE_PERSON_COMPANY, SALESFORCE_STATUS, salesforceAlert, salesforceErrorText,
  salesforceLead, salesforceOn,
} from "../../src/logic/salesforce.js";

// The Salesforce record (src/logic/salesforce.js, README.md "Záznam v Salesforce"): the Lead each stored lead gets,
// the alert a failed create leaves, and the gate that keeps the Salesforce node off unless salesforceEnabled is true.
const VERSIONS = { prompt: "a".repeat(64), workflow: "b".repeat(64) };
const SENT = { name: "Jana Testová", email: "jana@example.com", ico: "27082440", message: "Dobrý den, kolik stojí 40 váz s logem? Jana", consent: true };
const FIRM = { status: "found", firm: "Alza.cz a.s.", seat: "Jankovcova 1522/53, Holešovice, 17000 Praha 7", legalForm: "121", founded: "", closed: "", dic: "", person: false, liquidation: false };
const PERSON = { ...FIRM, firm: "Jana Testová", seat: "Domov 1, 11000 Praha 1", legalForm: "101", person: true };
const AI_OK = { ok: true, triage: { category: "poptavka", priority: "vysoka", summary: "40 váz s logem", language: "cs", reply_draft: "Dobrý den" }, model: "claude-opus-5-5", fallbackRan: false };
const AI_SPAM = { ok: true, triage: { category: "spam", priority: "nizka", summary: "reklama", language: "cs", reply_draft: "" }, model: "claude-opus-5-5", fallbackRan: false };

/** finishLead's result plus the stored receipt, as the two Code nodes see them ("Dokonči", "Zapiš účtenku"). */
function stored({ sent = SENT, ares = FIRM, ai = AI_OK, hidePersons = false, id = 41, createdAt = "2026-11-04T23:12:03.512Z" } = {}) {
  const { lead, flags } = normalizeLead(sent, "2026-11-04T23:12:01.000Z");
  const done = { mode: "live", route: "local", config: { aiEnabled: true, salesforceEnabled: true, teamEmail: "tym@example.com", versions: VERSIONS }, ...finishLead({ lead, flags, ares, ai }, { hidePersons }) };
  return { done, receipt: { ...receiptRow(done, VERSIONS), id, createdAt } };
}
const noPersonalData = (out, label) => {
  const s = JSON.stringify(out);
  for (const v of ["Jana", "jana@example.com", "kolik stojí", "40 váz", "Domov 1"]) assert.ok(!s.includes(v), `${label}: holds "${v}"`);
};

// ---- the Lead -----------------------------------------------------------------------------------------------------

test("lead for a firm ARES found: fixed fields, firm, IČO and seat, no name, e-mail, message or summary", () => {
  const { done, receipt } = stored();
  const lead = salesforceLead(done, receipt);
  assert.deepEqual(Object.keys(lead), SALESFORCE_FIELDS);
  // The receipt's UTC date (23:12 UTC is already 5 November in Prague): a receipt is named by its UTC date and number.
  assert.equal(lead.LastName, "Poptávka č. 41 (2026-11-04)");
  assert.equal(lead.Company, "Alza.cz a.s.");
  assert.equal(lead.LeadSource, "Web");
  assert.equal(lead.Status, SALESFORCE_STATUS.open);
  assert.equal(lead.Rating, "Hot");
  assert.deepEqual([lead.Street, lead.City, lead.PostalCode], ["Jankovcova 1522/53, Holešovice", "Praha 7", "170 00"]);
  assert.deepEqual(lead.Description.split("\n"), [
    "Kategorie: poptávka",
    "Priorita: vysoká",
    "Třídění: Claude",
    "ARES: firma nalezena",
    "IČO: 27082440",
    "Sídlo: Jankovcova 1522/53, Holešovice, 17000 Praha 7",
    "Účtenka: č. 41, 2026-11-04T23:12:03.512Z (UTC)",
    "Jméno, e-mail a text zprávy se do Salesforce nepřenášejí; jsou jen v n8n (tabulka poptavky).",
  ]);
  noPersonalData(lead, "firm");
});

test("lead for a sole trader: no IČO, name or seat, in the local build (no hidePersons) and the public one", () => {
  for (const hidePersons of [false, true]) {
    const { done, receipt } = stored({ ares: PERSON, hidePersons });
    const lead = salesforceLead(done, receipt);
    assert.equal(lead.Company, SALESFORCE_PERSON_COMPANY);
    assert.ok(!lead.Description.includes("27082440") && !lead.Description.includes("Sídlo"), lead.Description);
    assert.match(lead.Description, /^ARES: podnikající fyzická osoba$/m);
    assert.deepEqual([lead.Street, lead.City, lead.PostalCode], ["", "", ""]);
    noPersonalData(lead, `person ${hidePersons}`);
  }
});

test("lead without a confirmed firm: the placeholder company and no IČO, whatever was typed", () => {
  const cases = [
    [{ status: "not_found", firm: "", seat: "", person: false, liquidation: false }, "IČO v ARES není", "99999994"],
    [{ status: "error", firm: "", seat: "", person: false, liquidation: false }, "ARES neodpověděl", "27082440"],
    [{ status: "invalid", firm: "", seat: "", person: false, liquidation: false }, "neplatné IČO", "Jana Testová"],
    [{ status: "skipped", firm: "", seat: "", person: false, liquidation: false }, "bez IČO", ""],
  ];
  for (const [ares, label, ico] of cases) {
    const { done, receipt } = stored({ sent: { ...SENT, ico }, ares });
    const lead = salesforceLead(done, receipt);
    assert.equal(lead.Company, SALESFORCE_NO_COMPANY, label);
    assert.match(lead.Description, new RegExp(`^ARES: ${label}$`, "m"));
    assert.ok(!/IČO:/.test(lead.Description), `${label}: ${lead.Description}`);
    assert.deepEqual([lead.Street, lead.City, lead.PostalCode], ["", "", ""], label);
    if (ico) assert.ok(!JSON.stringify(lead).includes(ico), `${label}: holds ${ico}`);
    noPersonalData(lead, label);
  }
});

test("a closed firm keeps its name and IČO; spam is recorded but closed at once; ratings follow the priority", () => {
  const closed = salesforceLead(...Object.values(stored({ ares: { ...FIRM, status: "closed" } })));
  assert.equal(closed.Company, "Alza.cz a.s.");
  assert.match(closed.Description, /^ARES: firma zanikla$/m);
  assert.match(closed.Description, /^IČO: 27082440$/m);
  const spam = salesforceLead(...Object.values(stored({ ai: AI_SPAM })));
  assert.equal(spam.Status, SALESFORCE_STATUS.spam);
  assert.equal(spam.Rating, "Cold");
  for (const [priority, rating] of [["vysoka", "Hot"], ["stredni", "Warm"], ["nizka", "Cold"]]) {
    const ai = { ...AI_OK, triage: { ...AI_OK.triage, priority } };
    assert.equal(salesforceLead(...Object.values(stored({ ai }))).Rating, rating, priority);
  }
});

test("the rules path names its reason code, and the checks come from the fixed list only", () => {
  const { done, receipt } = stored({ ai: null, sent: { ...SENT, ico: "" }, ares: { status: "skipped", firm: "", seat: "", person: false, liquidation: false } });
  const lead = salesforceLead(done, receipt);
  assert.match(lead.Description, /^Třídění: pravidla \(ai_off\)$/m);
  assert.match(lead.Description, /^Kontroly: ico_missing$/m);
  const forged = salesforceLead(done, { ...receipt, reason: "Jana Testová", checks: "ico_missing,<b>x</b>", path: "claude", category: "x", priority: "y" });
  assert.match(forged.Description, /^Třídění: Claude$/m);
  assert.match(forged.Description, /^Kategorie: neznámá$/m);
  assert.match(forged.Description, /^Kontroly: ico_missing$/m);
  assert.equal(forged.Rating, "");
  assert.ok(!JSON.stringify(forged).includes("<b>"));
});

test("odd input: no throw, one-line firm names within Salesforce's limits, no receipt number", () => {
  for (const [done, receipt] of [[null, null], [{}, {}], [{ ares: "x", row: 5, lead: [] }, { id: -1, createdAt: "not a date" }]]) {
    const lead = salesforceLead(done, receipt);
    assert.deepEqual(Object.keys(lead), SALESFORCE_FIELDS);
    assert.equal(lead.LastName, "Poptávka bez čísla");
    assert.equal(lead.Company, SALESFORCE_NO_COMPANY);
  }
  const { done, receipt } = stored({ ares: { ...FIRM, firm: `Firma\n\u0007s.r.o.${"x".repeat(400)}`, seat: "Ulice 1\r\nPraha" } });
  const lead = salesforceLead(done, receipt);
  assert.ok(lead.Company.length <= 255 && !/[\u0000-\u001f]/.test(lead.Company), lead.Company);
  assert.ok(lead.Company.startsWith("Firma s.r.o.x"));
  assert.match(lead.Description, /^Sídlo: Ulice 1 Praha$/m);
  // No "PSČ town" part at the end: the address fields stay empty and the seat is only in the Description.
  assert.deepEqual([lead.Street, lead.City, lead.PostalCode], ["", "", ""]);
  assert.ok(lead.LastName.length <= 80);
});

test("the seat's address fields: street and district, the town, the PSČ written 170 00", () => {
  const cases = [
    ["Staňkova 381/37, Ponava, 61200 Brno", ["Staňkova 381/37, Ponava", "Brno", "612 00"]],
    ["Letenská 525/15, Malá Strana, 11800 Praha 1", ["Letenská 525/15, Malá Strana", "Praha 1", "118 00"]],
    ["č.p. 12, 250 01 Zápy", ["č.p. 12", "Zápy", "250 01"]],
    ["17000 Praha 7", ["", "Praha 7", "170 00"]],
    ["Ulice 1, Praha", ["", "", ""]],
    ["Ulice 1, 1700 Praha", ["", "", ""]],
    ["", ["", "", ""]],
  ];
  for (const [seat, want] of cases) {
    const lead = salesforceLead(...Object.values(stored({ ares: { ...FIRM, seat } })));
    assert.deepEqual([lead.Street, lead.City, lead.PostalCode], want, seat);
  }
  const long = salesforceLead(...Object.values(stored({ ares: { ...FIRM, seat: `Ulice 1, 11000 ${"Praha".repeat(20)}` } })));
  assert.ok(long.City.length <= 40, long.City);
});

test("salesforceOn: only the boolean true switches it on", () => {
  assert.equal(salesforceOn({ salesforceEnabled: true }), true);
  for (const v of [false, "true", 1, "", null, undefined]) assert.equal(salesforceOn({ salesforceEnabled: v }), false, String(v));
  assert.equal(salesforceOn(null), false);
});

// ---- a failed create ----------------------------------------------------------------------------------------------

test("alert: the receipt and Salesforce's error with its code, never a value of the lead", () => {
  const { done, receipt } = stored();
  const lead = salesforceLead(done, receipt);
  // The error item as n8n hands it on: the Lead the node tried to write, merged with the node's error fields.
  const json = { ...lead, error: "Bad request - please check your parameters", description: "No such column 'NeexistujiciPole__c' on sobject of type Lead", httpCode: "400", errorCode: "INVALID_FIELD", fields: null };
  const error = { message: "Bad request - please check your parameters", description: "No such column 'NeexistujiciPole__c' on sobject of type Lead" };
  const alert = salesforceAlert({ receipt, error, json, teamEmail: "tym@example.com", nowMs: Date.parse("2026-11-05T10:00:00Z") });
  assert.deepEqual(Object.keys(alert), ["prijato", "druh", "komu", "predmet", "text"]);
  assert.equal(alert.prijato, "2026-11-05T10:00:00.000Z");
  assert.equal(alert.druh, "chyba");
  assert.equal(alert.komu, "tym@example.com");
  assert.equal(alert.predmet, "Záznam v Salesforce se nevytvořil: účtenka č. 41");
  assert.match(alert.text, /^Chyba: Bad request - please check your parameters \(No such column 'NeexistujiciPole__c' on sobject of type Lead\) \[INVALID_FIELD, HTTP 400\]$/m);
  assert.match(alert.text, /^Účtenka: č\. 41, 2026-11-04T23:12:03\.512Z \(UTC\)$/m);
  for (const v of ["Alza.cz", "27082440", "Jankovcova", "Poptávka č. 41"]) assert.ok(!JSON.stringify(alert).includes(v), v);
  noPersonalData(alert, "alert");
});

test("alert: an error with no text, a code that is not a code, and a json error string", () => {
  const { receipt } = stored();
  assert.match(salesforceAlert({ receipt }).text, /^Chyba: n8n k chybě nedal text/m);
  assert.equal(salesforceErrorText({ message: "x" }, { errorCode: "lowercase or <b>", httpCode: "999" }), "x");
  assert.equal(salesforceErrorText(undefined, { error: "Cannot read properties of undefined (reading 'instance_url')" }), "Cannot read properties of undefined (reading 'instance_url')");
  assert.equal(salesforceErrorText({ message: "REQUEST_LIMIT_EXCEEDED: TotalRequests Limit exceeded." }, { errorCode: "REQUEST_LIMIT_EXCEEDED", httpCode: 403 }), "REQUEST_LIMIT_EXCEEDED: TotalRequests Limit exceeded. [HTTP 403]");
  assert.equal(salesforceAlert({ receipt: null }).predmet, "Záznam v Salesforce se nevytvořil");
});

// ---- the gate in the built workflows ------------------------------------------------------------------------------

const OUT = "test/out/unit-salesforce";
const BUILDS = {
  local: [],
  test: ["--test"],
  "test-no-ai-salesforce": ["--test", "--no-ai", "--salesforce"],
  "test-no-ai-salesforce-fail": ["--test", "--no-ai", "--salesforce-fail"],
  public: ["--public"],
};
const built = new Map();
function intake(variant) {
  if (!built.has(variant)) {
    const out = `${OUT}/${variant}`;
    rmSync(join(ROOT, out), { recursive: true, force: true });
    execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...BUILDS[variant], "--out", out], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    built.set(variant, readFileSync(join(ROOT, out, "1-prijem.json"), "utf8"));
  }
  return JSON.parse(built.get(variant));
}
const config = (wf) => JSON.parse(wf.nodes.find((n) => n.name === "Nastavení").parameters.assignments.assignments[0].value);
const node = (wf, name) => wf.nodes.find((n) => n.name === name);

test("built workflows: the gate, the switch per build, the public build without Salesforce", () => {
  for (const variant of Object.keys(BUILDS)) assert.deepEqual(salesforceProblems(intake(variant), { publicBuild: variant === "public" }), [], variant);
  assert.equal(config(intake("local")).salesforceEnabled, true);
  assert.equal(config(intake("test")).salesforceEnabled, false);
  assert.equal(config(intake("test-no-ai-salesforce")).salesforceEnabled, true);
  assert.equal(config(intake("test-no-ai-salesforce-fail")).salesforceEnabled, true);
  assert.equal(config(intake("public")).salesforceEnabled, false);
  assert.ok(!intake("public").nodes.some((n) => /salesforce/i.test(n.type) || /Salesforce/.test(n.name)));
  const wf = intake("local");
  const create = node(wf, "Vytvoř lead v Salesforce");
  assert.deepEqual(create.credentials, { salesforceOAuth2Api: SALESFORCE_CREDENTIAL });
  assert.equal(create.onError, "continueErrorOutput");
  assert.ok(salesforceGateOf(node(wf, "Salesforce?")));
  assert.deepEqual(wf.connections["Vytvoř lead v Salesforce"].main[1], [{ node: "Upozornění (Salesforce)", type: "main", index: 0 }]);
  assert.ok(wf.connections["Zapiš účtenku"].main[0].some((c) => c.node === "Salesforce?"));
  // Only the --salesforce-fail build carries the field no org has.
  assert.ok(!JSON.stringify(wf).includes(SALESFORCE_FAIL_FIELD));
  assert.ok(JSON.stringify(intake("test-no-ai-salesforce-fail")).includes(SALESFORCE_FAIL_FIELD));
  // n8n v1 order runs the lowest branch last: the Salesforce gate sits below both Sheets gates.
  assert.ok(node(wf, "Salesforce?").position[1] > node(wf, "Veřejný list?").position[1]);
});

test("salesforceProblems catches an ungated, failing, retrying or differently signed-in node", () => {
  const base = () => intake("local");
  let wf = base();
  wf.connections["Zapiš účtenku"].main[0].push({ node: "Vytvoř lead v Salesforce", type: "main", index: 0 });
  assert.match(salesforceProblems(wf).join("\n"), /reachable without a Salesforce gate/);
  wf = base();
  node(wf, "Salesforce?").disabled = true;
  assert.match(salesforceProblems(wf).join("\n"), /reachable without a Salesforce gate/);
  wf = base();
  node(wf, "Salesforce?").onError = "continueRegularOutput";
  assert.match(salesforceProblems(wf).join("\n"), /reachable without a Salesforce gate/);
  wf = base();
  node(wf, "Salesforce?").parameters.conditions.conditions[0].leftValue = "={{ $('Dokonči').first().json.config.salesforceEnabled }}";
  assert.match(salesforceProblems(wf).join("\n"), /reachable without a Salesforce gate/);
  wf = base();
  delete node(wf, "Vytvoř lead v Salesforce").onError;
  assert.match(salesforceProblems(wf).join("\n"), /a Salesforce error would fail the run/);
  wf = base();
  wf.connections["Vytvoř lead v Salesforce"].main[1] = [];
  assert.match(salesforceProblems(wf).join("\n"), /a Salesforce error would fail the run/);
  wf = base();
  node(wf, "Vytvoř lead v Salesforce").retryOnFail = true;
  assert.match(salesforceProblems(wf).join("\n"), /retries/);
  wf = base();
  node(wf, "Vytvoř lead v Salesforce").credentials = { salesforceJwtApi: { id: "x", name: "y" } };
  assert.match(salesforceProblems(wf).join("\n"), /signs in with/);
  assert.match(salesforceProblems(base(), { publicBuild: true }).join("\n"), /a Salesforce node in the public build/);
});

test("build flags: --salesforce and --salesforce-fail go with --test --no-ai only, alone", () => {
  const build = (...args) => execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...args, "--print-versions"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.throws(() => build("--salesforce"), /--salesforce goes with --test --no-ai/);
  assert.throws(() => build("--test", "--salesforce"), /--salesforce goes with --test --no-ai/);
  assert.throws(() => build("--public", "--no-ai", "--salesforce-fail"), /--salesforce-fail goes with --test --no-ai/);
  assert.throws(() => build("--test", "--no-ai", "--salesforce", "--salesforce-fail"), /cannot be combined/);
  assert.throws(() => build("--test", "--no-ai", "--salesforce", "--sheets-local"), /build and run them separately/);
  assert.match(build("--test", "--no-ai", "--salesforce"), /variant=test-no-ai-salesforce\n/);
  assert.match(build("--test", "--no-ai", "--salesforce-fail"), /variant=test-no-ai-salesforce-fail\n/);
});
