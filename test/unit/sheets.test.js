import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { documentOf, gateOf, googleGateProblems, LOCAL_TEST_SHEETS, SHEETS_FAIL_ID, sheetsIdProblems } from "../../scripts/google-gate.js";
import { ROW_COLUMNS } from "../../src/logic/emails.js";
import { REASON_CODES } from "../../src/logic/receipts.js";
import {
  cleanupPlan, cleanupProblem, fromPragueWall, PRIVATE_RECEIPT_COLUMN, PUBLIC_SHEET_COLUMNS, pragueHour,
  privateSheetRow, publicSheetRow, sheetRowFor, sheetsAlert, sheetsErrorText, sheetsOn, sheetTimeSpan,
} from "../../src/logic/sheets.js";

// The Google Sheets copy (src/logic/sheets.js, README.md "Kopie do Google Sheets"): the two rows, the gate that keeps
// every Google node off while a file ID is empty, and what the hourly clean-up deletes.
const H = 3600000;
const RECEIPT = {
  id: 41, createdAt: "2026-11-04T09:12:03.512Z", updatedAt: "2026-11-04T09:12:03.512Z", v: 1, path: "rules",
  reason: "daily_cap", model: "", fallback: false, category: "poptavka", priority: "stredni", checks: "ico_missing",
  ares_found: false, prompt: "", workflow: "a".repeat(64),
};
const ROW = {
  prijato: "2026-11-04T09:12:01.000Z", jmeno: "Jana Testová", email: "jana@example.com", ico: "27082440", firma: "Alza.cz a.s.",
  sidlo: "Praha", ares: "nalezeno", kategorie: "poptávka", priorita: "střední", shrnuti: "40 váz s logem", trideni: "pravidla", stav: "nová",
};

// ---- the rows ---------------------------------------------------------------------------------------------------

test("private row: the stored lead row under its Czech headers plus the receipt number; the public form drops name and e-mail", () => {
  const row = privateSheetRow(ROW, RECEIPT);
  assert.deepEqual(Object.keys(row), [...ROW_COLUMNS.map(([, h]) => h), PRIVATE_RECEIPT_COLUMN]);
  assert.equal(row["Přijato"], ROW.prijato);
  assert.equal(row["E-mail"], ROW.email);
  assert.equal(row[PRIVATE_RECEIPT_COLUMN], 41);
  const anon = privateSheetRow(ROW, RECEIPT, { contact: false });
  assert.ok(!("Jméno" in anon) && !("E-mail" in anon));
  assert.equal(Object.keys(anon).length, ROW_COLUMNS.length - 1);
  // No summary (it can hold the visitor's words), and an empty IČO cell for a sole trader.
  const bare = privateSheetRow(ROW, RECEIPT, { contact: false, text: false, ico: false });
  assert.ok(!("Shrnutí" in bare));
  assert.equal(bare["IČO"], "");
  assert.equal(Object.keys(bare).length, ROW_COLUMNS.length - 2);
  // Missing values are empty cells, never "undefined"; a receipt without a valid id leaves the number empty.
  const sparse = privateSheetRow({ prijato: ROW.prijato, ico: null }, { id: "41" });
  assert.equal(sparse["IČO"], "");
  assert.equal(sparse["Firma"], "");
  assert.equal(sparse[PRIVATE_RECEIPT_COLUMN], "");
});

test("public row: only the allowed columns, each value from the receipt and from a closed list", () => {
  const row = publicSheetRow(RECEIPT, { linked: true, siteUrl: "https://demo.example.com/" });
  assert.deepEqual(Object.keys(row), PUBLIC_SHEET_COLUMNS);
  assert.deepEqual(Object.values(row), [
    "2026-11-04 10:00", "poptávka (inquiry)", "střední (medium)", "pravidla (rules)", "daily_cap", 41,
    "https://demo.example.com/overeni#u-2026-11-04-41",
  ]);
  // Claude: no reason, whatever the row says.
  assert.equal(publicSheetRow({ ...RECEIPT, path: "claude", reason: "daily_cap" })["Důvod pravidel / Rules reason"], "");
  // Every reason code passes; free text in reason does not.
  for (const code of REASON_CODES.filter((c) => c !== "http_NNN").concat(["http_529"])) assert.equal(publicSheetRow({ ...RECEIPT, reason: code })["Důvod pravidel / Rules reason"], code);
  for (const bad of ["http_NNN", "Jana Testová", "=HYPERLINK(\"x\")", 5]) assert.equal(publicSheetRow({ ...RECEIPT, reason: bad })["Důvod pravidel / Rules reason"], "");
  // Anything else on the input row (the lead's own values, say) never reaches the public row.
  const leaky = { ...RECEIPT, ...ROW, message: "Dobrý den, tajná zakázka", category: "<b>x</b>", priority: "urgentní", path: "human" };
  const out = publicSheetRow(leaky, { linked: true });
  assert.deepEqual(Object.keys(out), PUBLIC_SHEET_COLUMNS);
  const text = Object.values(out).join("\n");
  for (const s of [...Object.values(ROW), "tajná", "<b>", "urgentní", "human"]) assert.ok(!text.includes(s), s);
  assert.equal(out["Kategorie / Category"], "");
  assert.equal(out["Třídění / Sorted by"], "");
  // A value of any other type is dropped too.
  assert.deepEqual(Object.values(publicSheetRow({ id: 1.5, createdAt: 1767225600000, category: ["poptavka"] })), ["", "", "", "", "", "", ""]);
});

test("public row link: only in the public demo, an https origin or the path alone", () => {
  assert.equal(publicSheetRow(RECEIPT)["Ověření / Check"], "");
  assert.equal(publicSheetRow(RECEIPT, { linked: true })["Ověření / Check"], "/overeni#u-2026-11-04-41");
  for (const bad of ["http://demo.example.com", "javascript:alert(1)", "https://demo.example.com/x?y", "https://a b"]) {
    assert.equal(publicSheetRow(RECEIPT, { linked: true, siteUrl: bad })["Ověření / Check"], "/overeni#u-2026-11-04-41", bad);
  }
  // The link names the receipt's UTC day, as /overeni does, also when Prague is already on the next day.
  const late = publicSheetRow({ ...RECEIPT, createdAt: "2026-11-04T23:03:12.345Z" }, { linked: true });
  assert.equal(late["Hodina (Praha) / Hour (Prague)"], "2026-11-05 00:00");
  assert.equal(late["Ověření / Check"], "/overeni#u-2026-11-04-41");
});

test("sheetRowFor: the private row without contact columns and summary and the public row with links in the public demo", () => {
  const local = { row: ROW, config: { publicDemo: false } };
  const demo = { row: ROW, config: { publicDemo: true, siteUrl: "https://demo.example.com" } };
  assert.ok("E-mail" in sheetRowFor("private", local, RECEIPT));
  assert.ok(!("E-mail" in sheetRowFor("private", demo, RECEIPT)));
  // The summary is the rules' first sentence of the message: never in the public demo's file.
  assert.ok(!("Shrnutí" in sheetRowFor("private", demo, RECEIPT)));
  assert.ok("Shrnutí" in sheetRowFor("private", local, RECEIPT));
  assert.ok(!JSON.stringify(sheetRowFor("private", demo, RECEIPT)).includes(ROW.shrnuti));
  // A sole trader's IČO names a person: empty in the public demo (by the ARES flag, or by the stored firm label).
  const trader = { ...demo, ares: { status: "found", person: true }, row: { ...ROW, firma: "podnikající fyzická osoba", sidlo: "" } };
  assert.equal(sheetRowFor("private", trader, RECEIPT)["IČO"], "");
  assert.equal(sheetRowFor("private", { ...trader, ares: { status: "found", person: false } }, RECEIPT)["IČO"], "");
  const firm = { ...demo, ares: { status: "found", person: false } };
  assert.equal(sheetRowFor("private", firm, RECEIPT)["IČO"], ROW.ico);
  assert.equal(sheetRowFor("private", { ...demo, ares: { status: "closed", person: false } }, RECEIPT)["IČO"], ROW.ico);
  // The field is free text: in the public demo only an IČO that ARES found as a firm reaches the file. Anything typed
  // that fails the checksum (a name, a person's DIČ), an IČO not in ARES, an ARES error or no lookup at all: empty.
  for (const status of ["invalid", "not_found", "error", "skipped", undefined]) {
    const typed = { ...demo, ares: status ? { status, person: false } : undefined, row: { ...ROW, ico: "JanNovak" } };
    assert.equal(sheetRowFor("private", typed, RECEIPT)["IČO"], "", String(status));
  }
  assert.equal(sheetRowFor("private", demo, RECEIPT)["IČO"], "");
  // The local build keeps every IČO as stored (its rows hold names and e-mails anyway, and it has no clean-up).
  assert.equal(sheetRowFor("private", { ...trader, config: { publicDemo: false } }, RECEIPT)["IČO"], ROW.ico);
  assert.equal(sheetRowFor("private", { ...local, ares: { status: "invalid" }, row: { ...ROW, ico: "JanNovak" } }, RECEIPT)["IČO"], "JanNovak");
  assert.equal(sheetRowFor("public", local, RECEIPT)["Ověření / Check"], "");
  assert.equal(sheetRowFor("public", demo, RECEIPT)["Ověření / Check"], "https://demo.example.com/overeni#u-2026-11-04-41");
  assert.throws(() => sheetRowFor("other", local, RECEIPT), /unknown sheet/);
});

test("Prague hours: winter, summer, both 02:00 hours of the autumn change, the hour after midnight", () => {
  assert.equal(pragueHour(Date.parse("2026-11-04T09:12:03Z")), "2026-11-04 10:00");
  assert.equal(pragueHour(Date.parse("2026-07-01T09:30:00Z")), "2026-07-01 11:00");
  assert.equal(pragueHour(Date.parse("2026-10-25T00:30:00Z")), "2026-10-25 02:00");
  assert.equal(pragueHour(Date.parse("2026-10-25T01:30:00Z")), "2026-10-25 02:00");
  assert.equal(pragueHour(Date.parse("2026-03-29T01:30:00Z")), "2026-03-29 03:00");
  assert.equal(pragueHour(Date.parse("2026-12-31T23:59:59Z")), "2027-01-01 00:00");
  // Back from the wall clock: the later instant in the autumn hour, and for the skipped spring hour.
  assert.equal(new Date(fromPragueWall(2026, 10, 25, 2, 30)).toISOString(), "2026-10-25T01:30:00.000Z");
  assert.equal(new Date(fromPragueWall(2026, 3, 29, 2, 30)).toISOString(), "2026-03-29T01:30:00.000Z");
  assert.equal(new Date(fromPragueWall(2026, 11, 4, 14, 30)).toISOString(), "2026-11-04T13:30:00.000Z");
});

test("a failed copy: the alert names the sheet, the receipt and Google's error, never a value of the lead", () => {
  const alert = sheetsAlert("private", { receipt: RECEIPT, error: { message: "The caller does not have permission\nline 2" }, teamEmail: "tym@example.com", nowMs: Date.parse("2026-11-04T09:12:05Z") });
  assert.deepEqual(Object.keys(alert), ["prijato", "druh", "komu", "predmet", "text"]);
  assert.equal(alert.druh, "chyba");
  assert.equal(alert.komu, "tym@example.com");
  assert.equal(alert.prijato, "2026-11-04T09:12:05.000Z");
  assert.equal(alert.predmet, "Kopie do Google Sheets se nezapsala: soukromý list, účtenka č. 41");
  assert.ok(alert.text.includes("The caller does not have permission line 2"));
  for (const s of [ROW.jmeno, ROW.email, ROW.ico, ROW.firma, ROW.sidlo, ROW.shrnuti, ROW.prijato]) assert.ok(!JSON.stringify(alert).includes(s), s);
  assert.ok(sheetsAlert("public", {}).text.includes("bez čísla"));
  // Where the missing row comes from, and the visitor's page only where there is one.
  assert.ok(alert.text.includes("z tabulky poptavky") && alert.text.includes("from the poptavky table"));
  assert.ok(!alert.text.includes("návštěvník") && !alert.text.includes("visitor"));
  const demo = sheetsAlert("public", { receipt: RECEIPT, publicDemo: true });
  assert.ok(demo.text.includes("z tabulky uctenky") && demo.text.includes("from the uctenky table"));
  assert.ok(demo.text.includes("návštěvník viděl výsledek jako obvykle") && demo.text.includes("and the visitor saw the usual result"));
  // n8n's NodeApiError: generic text in message, Google's reason in description; both kept, a repeat dropped.
  assert.equal(sheetsErrorText({ message: "Forbidden - perhaps check your credentials?", description: "The caller does not have permission" }), "Forbidden - perhaps check your credentials? (The caller does not have permission)");
  assert.equal(sheetsErrorText({ message: "Requested entity was not found.", description: "Requested entity was not found." }), "Requested entity was not found.");
  assert.equal(sheetsErrorText({ message: "not found", description: "Requested entity was not found." }), "Requested entity was not found.");
  assert.equal(sheetsErrorText({ message: "secretOrPrivateKey must have a value" }), "secretOrPrivateKey must have a value");
  assert.equal(sheetsErrorText({ description: "only a description" }), "only a description");
  assert.equal(sheetsErrorText({ cause: { message: "from the cause" } }), "from the cause");
  assert.equal(sheetsErrorText("x".repeat(400)).length, 300);
  assert.equal(sheetsErrorText(undefined), "");
});

// ---- the gate ---------------------------------------------------------------------------------------------------

const BUILDS = { local: [], public: ["--public"], test: ["--test"], fail: ["--test", "--no-ai", "--sheets-fail"], sheetsLocal: ["--test", "--no-ai", "--sheets-local"] };
const OUT = "test/out/unit-sheets";
const built = {};
const workflow = (variant, file) => {
  if (!built[variant]) {
    const out = `${OUT}/${variant}`;
    rmSync(join(ROOT, out), { recursive: true, force: true });
    execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...BUILDS[variant], "--out", out], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    built[variant] = true;
  }
  return JSON.parse(readFileSync(join(ROOT, OUT, variant, file), "utf8"));
};
const configOf = (wf, name = "Nastavení") => JSON.parse(wf.nodes.find((n) => n.name === name).parameters.assignments.assignments[0].value);
/** An n8n "={{ ... }}" expression as a function of $ and $json (enough for these simple ones). */
const evaluate = (expr, { $, $json } = {}) => new Function("$", "$json", `return (${expr.replace(/^=\{\{/, "").replace(/\}\}$/, "")});`)($, $json);

test("sheetsOn and the built gates: an empty, blank or missing ID stops the branch", () => {
  const wf = workflow("public", "1-prijem.json");
  const gates = wf.nodes.filter(gateOf);
  assert.deepEqual(gates.map((n) => n.name), ["Soukromý list?", "Veřejný list?"]);
  for (const gate of gates) {
    const { key } = gateOf(gate);
    for (const value of ["", "   ", undefined, null, "1AbC-xyz_0123456789abcdefghijklmnopqrstuv", " 1AbC "]) {
      const config = { [key]: value };
      const $ = (name) => { assert.equal(name, "Dokonči"); return { first: () => ({ json: { config } }) }; };
      assert.equal(evaluate(gate.parameters.conditions.conditions[0].leftValue, { $ }), sheetsOn(config, key === "sheetsPrivateId" ? "private" : "public"), `${gate.name} ${JSON.stringify(value)}`);
    }
  }
  // The copy node reads the same setting, trimmed.
  const copy = wf.nodes.find((n) => n.name === "Kopie do veřejného listu");
  assert.equal(evaluate(copy.parameters.documentId.value, { $: () => ({ first: () => ({ json: { config: { sheetsPublicId: " abc " } } }) }) }), "abc");
  assert.equal(documentOf(copy).key, "sheetsPublicId");
  assert.equal(sheetsOn(null, "private"), false);
  assert.equal(sheetsOn({ sheetsPrivateId: 0 }, "private"), true);
});

test("every build: no Google node after the lead store or in the clean-up without its gate", () => {
  for (const variant of Object.keys(BUILDS)) {
    const files = variant === "public" ? ["1-prijem.json", "4-uklid.json"] : ["1-prijem.json"];
    for (const file of files) assert.deepEqual(googleGateProblems(workflow(variant, file)), [], `${variant} ${file}`);
  }
  // The settings: empty in the local build, always empty in the test build, the dummy file with --sheets-fail. The
  // public build has both IDs or neither (the owner's two files since 4 Nov 2026), and two different files.
  assert.equal(configOf(workflow("local", "1-prijem.json")).sheetsPrivateId, "");
  const pub = configOf(workflow("public", "1-prijem.json"));
  assert.equal(String(pub.sheetsPrivateId).trim() === "", String(pub.sheetsPublicId).trim() === "", "public build: both IDs or neither");
  if (String(pub.sheetsPrivateId).trim() !== "") assert.notEqual(pub.sheetsPrivateId, pub.sheetsPublicId);
  assert.deepEqual([configOf(workflow("test", "1-prijem.json")).sheetsPrivateId, configOf(workflow("test", "1-prijem.json")).sheetsPublicId], ["", ""]);
  assert.equal(configOf(workflow("fail", "1-prijem.json")).sheetsPrivateId, SHEETS_FAIL_ID);
  assert.equal(configOf(workflow("fail", "1-prijem.json")).aiEnabled, false);
  // --sheets-local: the owner's two local test files, AI off, never one of the server's files.
  const local = configOf(workflow("sheetsLocal", "1-prijem.json"));
  assert.deepEqual([local.sheetsPrivateId, local.sheetsPublicId, local.aiEnabled], [LOCAL_TEST_SHEETS.sheetsPrivateId, LOCAL_TEST_SHEETS.sheetsPublicId, false]);
  assert.deepEqual(sheetsIdProblems(local, pub), []);
  // The output: google branch keeps its own sheet (sheetUrl) and is no part of the copy.
  const intake = workflow("local", "1-prijem.json");
  assert.equal(documentOf(intake.nodes.find((n) => n.name === "Zapiš do Google Sheets")), null);
});

test("the gate check catches an ungated copy, a wrong setting and a copy whose error would fail the run", () => {
  const intake = () => structuredClone(workflow("public", "1-prijem.json"));
  const cleanup = () => structuredClone(workflow("public", "4-uklid.json"));
  // "Zapiš účtenku" straight to the row and the copy, past the gate.
  let wf = intake();
  wf.connections["Zapiš účtenku"].main[0].push({ node: "Řádek (soukromý list)", type: "main", index: 0 });
  assert.match(googleGateProblems(wf).join("\n"), /Kopie do soukromého listu: Google Sheets node after Ulož poptávku without a sheets gate/);
  // The private gate in front of a copy that writes to the public file.
  wf = intake();
  wf.nodes.find((n) => n.name === "Kopie do soukromého listu").parameters.documentId.value = "={{ String($('Dokonči').first().json.config.sheetsPublicId ?? '').trim() }}";
  assert.match(googleGateProblems(wf).join("\n"), /behind gate Soukromý list\? \(sheetsPrivateId\)/);
  // A gate that is always true is no gate.
  wf = intake();
  wf.nodes.find((n) => n.name === "Veřejný list?").parameters.conditions.conditions[0].leftValue = "={{ true }}";
  assert.match(googleGateProblems(wf).join("\n"), /Kopie do veřejného listu: Google Sheets node after Ulož poptávku/);
  // A copy without its error output would fail the run (and the visitor's result) on a Google error.
  wf = intake();
  delete wf.nodes.find((n) => n.name === "Kopie do veřejného listu").onError;
  assert.match(googleGateProblems(wf).join("\n"), /a Google error would fail the run/);
  wf = intake();
  wf.connections["Kopie do veřejného listu"].main[1] = [];
  assert.match(googleGateProblems(wf).join("\n"), /a Google error would fail the run/);
  // A disabled gate passes its input to the true output, and one that continues on error sends the item there when
  // its expression fails: neither is a gate.
  wf = intake();
  wf.nodes.find((n) => n.name === "Soukromý list?").disabled = true;
  assert.match(googleGateProblems(wf).join("\n"), /Kopie do soukromého listu: Google Sheets node after Ulož poptávku without a sheets gate/);
  for (const onError of ["continueRegularOutput", "continueErrorOutput"]) {
    wf = intake();
    wf.nodes.find((n) => n.name === "Veřejný list?").onError = onError;
    assert.match(googleGateProblems(wf).join("\n"), /Kopie do veřejného listu: Google Sheets node after Ulož poptávku/, onError);
  }
  wf = intake();
  wf.nodes.find((n) => n.name === "Veřejný list?").onError = "stopWorkflow";
  assert.deepEqual(googleGateProblems(wf), []);
  // The clean-up: a trigger straight to the read node.
  wf = cleanup();
  wf.connections["Každou hodinu (veřejný list)"].main[0].push({ node: "Načti veřejný list", type: "main", index: 0 });
  assert.match(googleGateProblems(wf).join("\n"), /Načti veřejný list: Google Sheets node after/);
  // A delete that retries would run its range again after the rows below moved up.
  wf = cleanup();
  wf.nodes.find((n) => n.name === "Smaž řádky (soukromý list)").retryOnFail = true;
  assert.match(googleGateProblems(wf).join("\n"), /Smaž řádky \(soukromý list\): retries/);
  wf = cleanup();
  wf.nodes.find((n) => n.name === "Načti veřejný list").maxTries = 2;
  assert.match(googleGateProblems(wf).join("\n"), /Načti veřejný list: retries/);
});

test("the file IDs: never one file for both copies, never a file shared by the local and the public build", () => {
  const ids = (a, b) => ({ sheetsPrivateId: a, sheetsPublicId: b });
  assert.deepEqual(sheetsIdProblems(ids("", ""), ids("", "")), []);
  assert.deepEqual(sheetsIdProblems(ids("", ""), ids("PRIV", "PUB")), []);
  assert.deepEqual(sheetsIdProblems(ids("LOCALP", "LOCALQ"), ids("PRIV", "PUB")), []);
  // The private row in the file anyone with the link can view, also with spaces around one of them.
  assert.match(sheetsIdProblems(null, ids("SAME", " SAME ")).join("\n"), /public build: sheetsPrivateId and sheetsPublicId are the same file/);
  assert.match(sheetsIdProblems(ids("SAME", "SAME"), null).join("\n"), /local build: .* same file/);
  // DEFAULTS flowing into the public build, or a local file the server writes too (either copy).
  assert.match(sheetsIdProblems(ids("PRIV", ""), ids("PRIV", "PUB")).join("\n"), /sheetsPrivateId: the local build writes to a file of the public build/);
  assert.match(sheetsIdProblems(ids("", "PUB"), ids("PRIV", "PUB")).join("\n"), /sheetsPublicId: the local build writes to a file of the public build/);
  assert.match(sheetsIdProblems(ids("PUB", ""), ids("PRIV", "PUB")).join("\n"), /sheetsPrivateId: the local build writes to a file of the public build/);
  // The --sheets-fail test file points both copies at the one file that does not exist.
  assert.deepEqual(sheetsIdProblems(ids(SHEETS_FAIL_ID, SHEETS_FAIL_ID), ids(SHEETS_FAIL_ID, SHEETS_FAIL_ID)), []);
});

test("the clean-up: one trigger per sheet, after the tables; the read keeps no rows in a saved run", () => {
  const wf = workflow("public", "4-uklid.json");
  const node = (name) => wf.nodes.find((n) => n.name === name);
  const cron = (name) => node(name).parameters.rule.interval[0].expression;
  // The public sheet's whole hours go just after the full hour, so they stay at most about an hour past the 168.
  assert.deepEqual([cron("Každou hodinu"), cron("Každou hodinu (soukromý list)"), cron("Každou hodinu (veřejný list)")], ["0 15 * * * *", "0 20 * * * *", "0 2 * * * *"]);
  for (const sheet of ["soukromý list", "veřejný list"]) {
    const read = node(`Načti ${sheet}`);
    assert.equal(read.parameters.operation, "read");
    assert.equal(read.executeOnce, true);
    assert.equal(read.alwaysOutputData, true);
    assert.deepEqual(read.parameters.options.outputFormatting, { values: { general: "UNFORMATTED_VALUE", date: "SERIAL_NUMBER" } });
    const del = node(`Smaž řádky (${sheet})`);
    assert.equal(del.parameters.operation, "delete");
    assert.equal(del.executeOnce, undefined, "one deletion per range");
    assert.deepEqual([del.parameters.startIndex, del.parameters.numberToDelete], ["={{ $json.start }}", "={{ $json.count }}"]);
    // The read feeds the plan (topmost, so it runs first, deletions included) and then the report.
    assert.deepEqual(wf.connections[`Načti ${sheet}`].main[0].map((c) => c.node), [`Staré řádky (${sheet})`, `Hlášení (${sheet})`]);
    assert.ok(node(`Staré řádky (${sheet})`).position[1] < node(`Hlášení (${sheet})`).position[1]);
  }
  assert.equal(wf.settings.saveDataErrorExecution, "none");
  assert.equal(wf.settings.saveManualExecutions, false);
  // The local and test builds have no clean-up workflow, as before.
  assert.throws(() => workflow("local", "4-uklid.json"), /ENOENT/);
});

// ---- the clean-up selection -------------------------------------------------------------------------------------

const items = (rows, column = "Přijato") => rows.map((value, i) => ({ json: { row_number: i + 2, [column]: value, "Účtenka": i + 1 } }));
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const ago = (hours, ms = 0) => new Date(NOW - hours * H - ms).toISOString();

test("clean-up: old rows go, new rows stay, the 168-hour boundary to the millisecond", () => {
  const plan = cleanupPlan(items([ago(200), ago(2), ago(168, 1), ago(168), ago(167)]), { sheet: "private", nowMs: NOW });
  assert.deepEqual(plan.old, [4, 2]);
  assert.deepEqual(plan.unreadable, []);
  assert.deepEqual(plan.ranges, [{ start: 4, count: 1 }, { start: 2, count: 1 }]);
  assert.equal(plan.cutoff, ago(168));
  // A time with whole seconds may mean any instant of that second: it goes once the whole second is past.
  const sec = new Date(NOW - 168 * H).toISOString().replace(".000Z", "Z");
  assert.deepEqual(cleanupPlan(items([sec]), { sheet: "private", nowMs: NOW }).old, []);
  assert.deepEqual(cleanupPlan(items([sec]), { sheet: "private", nowMs: NOW + 1000 }).old, [2]);
  // An offset is honoured.
  assert.deepEqual(cleanupPlan(items(["2026-11-13T12:59:59+01:00", "2026-11-13T13:00:00+01:00"]), { sheet: "private", nowMs: NOW }).old, [2]);
});

test("clean-up: a row whose time cannot be read is kept and reported, never deleted", () => {
  const bad = ["včera", "11/4/2026", "", true, 12, "2026-13-01", "2026-02-30", "2026-11-04T25:00:00Z", "=NOW()", null];
  const rows = bad.map((v, i) => ({ json: { row_number: i + 2, "Přijato": v, "Účtenka": i + 1 } }));
  rows.push({ json: { row_number: 20, "Přijato": ago(300), "Účtenka": 99 } });
  const plan = cleanupPlan(rows, { sheet: "private", nowMs: NOW });
  assert.deepEqual(plan.old, [20]);
  assert.deepEqual(plan.unreadable, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const problem = cleanupProblem(plan);
  assert.match(problem, /^Úklid Google Sheets \(soukromý list\): 10 řádků zůstává v listu, protože ve sloupci „Přijato“ nemají čitelný čas nebo mají čas v budoucnosti \(řádky 2, 3, 4, 5, 6, 7, 8, 9, 10, 11\)\. Opravte čas \(např\. 2026-11-04 14:30\), nebo řádky smažte ručně\./);
  assert.ok(problem.length <= 500, String(problem.length));
  const one = cleanupProblem(cleanupPlan(rows.slice(0, 1), { sheet: "private", nowMs: NOW }));
  assert.match(one, /1 řádek zůstává v listu, protože ve sloupci „Přijato“ nemá čitelný čas nebo má čas v budoucnosti \(řádek 2\)\. Opravte čas \(např\. 2026-11-04 14:30\), nebo řádek smažte ručně\./);
  assert.match(cleanupProblem(cleanupPlan(rows.slice(0, 3), { sheet: "private", nowMs: NOW })), /3 řádky zůstávají/);
  // A time far in the future would never be old: it is kept and reported too. Up to a day ahead (a clock a little
  // off, a Prague date typed for today) counts as a normal time.
  const ahead = [["4. 11. 2062 14:30", true], [ago(-30), true], [52000, true], [ago(-23), false], [ago(-1), false]];
  const aheadPlan = cleanupPlan(ahead.map(([v], i) => ({ json: { row_number: i + 2, "Přijato": v } })), { sheet: "private", nowMs: NOW });
  ahead.forEach(([value, reported], i) => assert.equal(aheadPlan.unreadable.includes(i + 2), reported, JSON.stringify(value)));
  assert.deepEqual(aheadPlan.old, []);
  // A thousand of them still fit the alert.
  const many = Array.from({ length: 1000 }, (_, i) => ({ json: { row_number: i + 2, "Přijato": "?" } }));
  assert.ok(cleanupProblem(cleanupPlan(many, { sheet: "public", nowMs: NOW })).length <= 500);
  assert.equal(cleanupProblem(cleanupPlan(items([ago(1)]), { sheet: "private", nowMs: NOW })), "");
});

test("clean-up: hand-typed times (Czech, ISO without a zone, a date alone, Google's serial numbers) as Prague time", () => {
  const now = Date.parse("2026-11-12T12:00:00.000Z"); // cutoff 2026-11-05T12:00Z = 13:00 in Prague
  const cases = [
    ["5. 11. 2026 12:59", true], ["5. 11. 2026 13:00", false], ["5.11.2026 12:58:59", true],
    ["2026-11-05 12:59", true], ["2026-11-05T13:00", false],
    ["2026-11-04", true], ["2026-11-05", false], // a date alone means the whole Prague day
    [46331 + 12.5 / 24, true], [46331 + 13.5 / 24, false], // 2026-11-05 12:30 and 13:30 in Prague
    [46330, true], [46331, false], // 2026-11-04 and 2026-11-05, whole days
    [100, null], [99999, null],
  ];
  const plan = cleanupPlan(items(cases.map(([v]) => v)), { sheet: "private", nowMs: now });
  cases.forEach(([value, old], i) => {
    const n = i + 2;
    const got = plan.old.includes(n) ? true : plan.unreadable.includes(n) ? null : false;
    assert.equal(got, old, JSON.stringify(value));
  });
  assert.deepEqual(sheetTimeSpan("2026-11-04"), { start: Date.parse("2026-11-03T23:00:00Z"), end: Date.parse("2026-11-04T23:00:00Z") });
  assert.deepEqual(sheetTimeSpan(46330.5), { start: Date.parse("2026-11-04T11:00:00Z"), end: Date.parse("2026-11-04T11:00:01Z") });
});

test("clean-up: the autumn and spring changes of Prague time, and 168 hours rather than 7 calendar days", () => {
  // 02:30 on 25 October happens twice; the row counts from the later one (01:30Z), so it is never deleted early.
  const fold = items(["2026-10-25 02:30"]);
  assert.deepEqual(cleanupPlan(fold, { sheet: "private", nowMs: Date.parse("2026-11-01T01:00:00Z") }).old, []);
  assert.deepEqual(cleanupPlan(fold, { sheet: "private", nowMs: Date.parse("2026-11-01T01:31:00Z") }).old, [2]);
  // 02:30 on 29 March does not exist; it is read as the later instant too.
  const gap = items(["29. 3. 2026 2:30"]);
  assert.deepEqual(cleanupPlan(gap, { sheet: "private", nowMs: Date.parse("2026-04-05T01:30:00Z") }).old, []);
  assert.deepEqual(cleanupPlan(gap, { sheet: "private", nowMs: Date.parse("2026-04-05T01:31:00Z") }).old, [2]);
  // A row from 12:00 in Prague on 20 October (summer time) goes after 168 hours, at 11:00 on 27 October (winter
  // time), an hour before 7 calendar days would end.
  const t = "2026-10-20T10:00:00.000Z";
  assert.deepEqual(cleanupPlan(items([t]), { sheet: "private", nowMs: Date.parse(t) + 168 * H }).old, []);
  assert.deepEqual(cleanupPlan(items([t]), { sheet: "private", nowMs: Date.parse(t) + 168 * H + 1 }).old, [2]);
  assert.ok(Date.parse(t) + 168 * H + 1 < Date.parse("2026-10-27T11:00:00Z"));
  // The public sheet's whole hours: a receipt from 10:59 in Prague shows "10:00" and goes once that hour is past.
  const hour = items(["2026-11-04 10:00"], PUBLIC_SHEET_COLUMNS[0]);
  assert.deepEqual(cleanupPlan(hour, { sheet: "public", nowMs: Date.parse("2026-11-11T09:59:59Z") }).old, []);
  assert.deepEqual(cleanupPlan(hour, { sheet: "public", nowMs: Date.parse("2026-11-11T10:00:00Z") }).old, [2]);
  // Both 02:00 hours of the autumn change are written "2026-10-25 02:00"; the row waits for the later one.
  const foldHour = items(["2026-10-25 02:00"], PUBLIC_SHEET_COLUMNS[0]);
  assert.deepEqual(cleanupPlan(foldHour, { sheet: "public", nowMs: Date.parse("2026-11-01T01:59:59Z") }).old, []);
  assert.deepEqual(cleanupPlan(foldHour, { sheet: "public", nowMs: Date.parse("2026-11-01T02:00:00Z") }).old, [2]);
});

/** The sheet after the deletions, the way Google applies them: each range in order, the rows below moving up. */
function applyPlan(sheet, plan) {
  const rows = [...sheet];
  for (const { start, count } of plan.ranges) rows.splice(start - 2, count);
  return rows;
}
const asItems = (sheet) => sheet.map((json, i) => ({ json: { row_number: i + 2, ...json } }));

test("clean-up: scattered and hand-sorted rows, bottom first, idempotent, at most 40 deletions a run", () => {
  const age = [200, 300, 1, 400, 500, 170, 2, 3, 900];
  const sheet = age.map((h, i) => ({ "Přijato": ago(h), "Účtenka": i + 1 }));
  const plan = cleanupPlan(asItems(sheet), { sheet: "private", nowMs: NOW });
  assert.deepEqual(plan.ranges, [{ start: 10, count: 1 }, { start: 5, count: 3 }, { start: 2, count: 2 }]);
  const left = applyPlan(sheet, plan);
  assert.deepEqual(left.map((r) => r["Účtenka"]), [3, 7, 8]);
  // Again on what is left: nothing more.
  assert.deepEqual(cleanupPlan(asItems(left), { sheet: "private", nowMs: NOW }).ranges, []);
  // The same rows sorted by hand in any order: the same rows go.
  for (let seed = 1; seed <= 20; seed++) {
    const shuffled = [...sheet].sort((a, b) => ((a["Účtenka"] * 7919 * seed) % 31) - ((b["Účtenka"] * 7919 * seed) % 31));
    const kept = applyPlan(shuffled, cleanupPlan(asItems(shuffled), { sheet: "private", nowMs: NOW }));
    assert.deepEqual(kept.map((r) => r["Účtenka"]).sort((a, b) => a - b), [3, 7, 8], `seed ${seed}`);
  }
  // Rows the read skips (an empty row between) keep the numbering intact.
  const gappy = [{ json: { row_number: 2, "Přijato": ago(200) } }, { json: { row_number: 4, "Přijato": ago(200) } }, { json: { row_number: 5, "Přijato": ago(1) } }];
  assert.deepEqual(cleanupPlan(gappy, { sheet: "private", nowMs: NOW }).ranges, [{ start: 4, count: 1 }, { start: 2, count: 1 }]);
  // Every other row old: 50 ranges, 40 now (the bottom ones), the rest an hour later.
  const alternate = Array.from({ length: 100 }, (_, i) => ({ "Přijato": ago(i % 2 ? 1 : 200), "Účtenka": i + 1 }));
  const capped = cleanupPlan(asItems(alternate), { sheet: "private", nowMs: NOW });
  assert.equal(capped.ranges.length, 40);
  assert.equal(capped.deferred, 10);
  assert.deepEqual(capped.ranges[0], { start: 100, count: 1 });
  const after = applyPlan(alternate, capped);
  const next = cleanupPlan(asItems(after), { sheet: "private", nowMs: NOW + H });
  assert.equal(next.ranges.length, 10);
  assert.equal(applyPlan(after, next).length, 50);
});

test("clean-up: an empty sheet, a missing time column, duplicate and header rows", () => {
  const empty = cleanupPlan([{ json: {} }], { sheet: "public", nowMs: NOW });
  assert.deepEqual([empty.rows, empty.ranges, empty.unreadable, empty.hasColumn], [0, [], [], true]);
  assert.equal(cleanupProblem(empty), "");
  assert.deepEqual(cleanupPlan([], { sheet: "private", nowMs: NOW }).ranges, []);
  // The header renamed by hand: nothing is deleted and the report says why.
  const renamed = cleanupPlan(items([ago(300), ago(400)], "Datum"), { sheet: "private", nowMs: NOW });
  assert.deepEqual([renamed.hasColumn, renamed.old, renamed.unreadable], [false, [], [2, 3]]);
  assert.match(cleanupProblem(renamed), /v záhlaví listu chybí sloupec „Přijato“, proto se nic nesmazalo \(2 řádky zůstávají\)/);
  // Duplicate row numbers count once, row 1 (the header) and odd numbers never.
  const odd = [
    { json: { row_number: 2, "Přijato": ago(300) } }, { json: { row_number: 2, "Přijato": ago(1) } },
    { json: { row_number: 1, "Přijato": ago(300) } }, { json: { row_number: "3", "Přijato": ago(300) } },
    { json: { row_number: 4.5, "Přijato": ago(300) } }, { json: { row_number: 6, "Přijato": "", "Účtenka": "" } },
  ];
  const plan = cleanupPlan(odd, { sheet: "private", nowMs: NOW });
  assert.deepEqual([plan.rows, plan.ranges], [1, [{ start: 2, count: 1 }]]);
  assert.throws(() => cleanupPlan([], { sheet: "other", nowMs: NOW }), /unknown sheet/);
  assert.throws(() => cleanupPlan([], { sheet: "private" }), /nowMs/);
});
