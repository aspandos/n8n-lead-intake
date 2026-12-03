import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { buildVersions, promptVersion, shieldFilterHash, sourceFiles, workflowManifest } from "../../scripts/build.js";
import { LOCAL_TEST_SHEETS, sheetsIdProblems } from "../../scripts/google-gate.js";
import { TRIAGE_SCHEMA, TRIAGE_SYSTEM, triageSystem } from "../../src/logic/claude.js";

// The versions every receipt carries (DESIGN-RECEIPTS.md section 4.10) and what the build writes for the receipts.
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const OUT = "test/out/unit-build";
const build = (...args) => execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const CONFIG = { company: "Demo s.r.o.", aiEnabled: true };
// The personal-data filter's hash, as sync-shield.js recorded it; the build writes it into filter builds only.
const FILTER = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter;
const SHIELD_PROMPT = promptVersion(triageSystem({ shield: true }));
const PLAIN_PROMPT = promptVersion(TRIAGE_SYSTEM);

test("prompt version: the system prompt and the output schema, nothing else", () => {
  assert.equal(promptVersion(), sha(`${TRIAGE_SYSTEM}\n${JSON.stringify(TRIAGE_SCHEMA)}`));
  assert.notEqual(promptVersion(`${TRIAGE_SYSTEM} `), promptVersion());
  assert.notEqual(promptVersion(TRIAGE_SYSTEM, { ...TRIAGE_SCHEMA, required: [] }), promptVersion());
  assert.equal(promptVersion(TRIAGE_SYSTEM, JSON.parse(JSON.stringify(TRIAGE_SCHEMA))), promptVersion());
});

test("workflow version: the same for LF and CRLF copies, different per variant and setting", () => {
  const lf = buildVersions({ variant: "test", config: CONFIG });
  const crlf = buildVersions({ variant: "test", config: CONFIG, read: (p) => readFileSync(join(ROOT, p), "utf8").replace(/\r?\n/g, "\r\n") });
  assert.equal(crlf.workflow, lf.workflow);
  assert.equal(crlf.manifest, lf.manifest);
  assert.notEqual(buildVersions({ variant: "public", config: CONFIG }).workflow, lf.workflow);
  assert.notEqual(buildVersions({ variant: "test-no-ai", config: CONFIG }).workflow, lf.workflow);
  assert.notEqual(buildVersions({ variant: "test", config: { ...CONFIG, aiEnabled: false } }).workflow, lf.workflow);
  // Key order in the config does not matter (the manifest sorts them); one changed file does.
  assert.equal(buildVersions({ variant: "test", config: { aiEnabled: true, company: "Demo s.r.o." } }).workflow, lf.workflow);
  const changed = buildVersions({ variant: "test", config: CONFIG, read: (p) => readFileSync(join(ROOT, p), "utf8") + (p === "src/logic/seal.js" ? "\n" : "") });
  assert.notEqual(changed.workflow, lf.workflow);
  // The manifest: header lines, then one "<sha256>  <path>" line per file, sorted, ending in a newline.
  const lines = lf.manifest.split("\n");
  assert.deepEqual(lines.slice(0, 3), ["lead-intake-build/1", "variant=test", `n8n=${JSON.parse(readFileSync(join(ROOT, "node_modules", "n8n", "package.json"), "utf8")).version}`]);
  assert.equal(lines[3], 'config={"aiEnabled":true,"company":"Demo s.r.o."}');
  assert.equal(lines.at(-1), "");
  const files = lines.slice(4, -1).map((l) => l.split("  ")[1]);
  assert.deepEqual(files, sourceFiles());
  assert.deepEqual(files, [...files].sort());
  for (const f of ["scripts/build.js", "scripts/inline.js", "src/logic/receipts.js", "src/nodes/seal.js", "src/nodes/visitor.css"]) assert.ok(files.includes(f), f);
  assert.equal(workflowManifest({ variant: "x", config: {}, n8nVersion: "1", files: [{ path: "b", text: "2\r\n" }, { path: "a", text: "1" }] }), `lead-intake-build/1\nvariant=x\nn8n=1\nconfig={}\n${sha("1")}  a\n${sha("2\n")}  b\n`);
});

test("prompt and filter versions: the filter paragraph makes its own prompt version, the public build keeps TRIAGE_SYSTEM's", () => {
  assert.notEqual(SHIELD_PROMPT, PLAIN_PROMPT);
  assert.equal(shieldFilterHash(), FILTER);
  assert.match(FILTER, /^[0-9a-f]{64}$/);
  const pub = buildVersions({ variant: "public", config: { ...CONFIG, shield: false } });
  assert.deepEqual([pub.prompt, pub.filter], [PLAIN_PROMPT, ""]);
  const local = buildVersions({ variant: "test", config: { ...CONFIG, shield: true } });
  assert.deepEqual([local.prompt, local.filter], [SHIELD_PROMPT, FILTER]);
  // Only shield: true switches it on; a setting without it is a build without the filter.
  for (const config of [CONFIG, { ...CONFIG, shield: "true" }, { ...CONFIG, shield: 1 }]) {
    const v = buildVersions({ variant: "public", config });
    assert.deepEqual([v.prompt, v.filter], [PLAIN_PROMPT, ""], JSON.stringify(config));
  }
  // The live public copy (server/workflows/, deployed) carries the same prompt version as the filter-free text, so the
  // filter changed nothing a public receipt names until it is switched on there.
  const deployed = join(ROOT, "server", "workflows", "1-prijem.json");
  if (existsSync(deployed)) {
    const wf = JSON.parse(readFileSync(deployed, "utf8"));
    const config = JSON.parse(wf.nodes.find((n) => n.name === "Nastavení").parameters.assignments.assignments[0].value);
    assert.equal(config.versions.prompt, PLAIN_PROMPT, "server/workflows/1-prijem.json");
  }
});

test("the manifest lists the filter service and its vendored copy, without its tests or bytecode", () => {
  const files = sourceFiles();
  const shield = files.filter((f) => f.startsWith("server/shield/"));
  // Walked here on its own: every file under server/shield/ except tests/, __pycache__ and .pyc.
  const want = [];
  const walk = (rel) => {
    for (const name of readdirSync(join(ROOT, rel))) {
      const path = `${rel}/${name}`;
      if (path === "server/shield/tests" || name === "__pycache__" || name.endsWith(".pyc")) continue;
      if (statSync(join(ROOT, path)).isDirectory()) walk(path);
      else want.push(path);
    }
  };
  walk("server/shield");
  assert.deepEqual(shield, want.sort());
  for (const f of ["server/shield/server.py", "server/shield/SOURCE.json"]) assert.ok(shield.includes(f), f);
  const source = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8"));
  for (const path of Object.keys(source.files)) assert.ok(shield.includes(`server/shield/vendor/${path}`), path);
  for (const f of shield) assert.ok(!f.startsWith("server/shield/tests/") && !f.includes("__pycache__") && !f.endsWith(".pyc"), f);
  // A change in the vendored filter changes the workflow version; the service's tests are never read for it.
  const read = [];
  const base = buildVersions({ variant: "test", config: CONFIG, read: (p) => (read.push(p), readFileSync(join(ROOT, p), "utf8")) });
  assert.ok(base.manifest.includes("  server/shield/vendor/assistant/sensitive.py\n"));
  assert.ok(!read.some((p) => p.startsWith("server/shield/tests/")), read.join(", "));
  const edited = buildVersions({ variant: "test", config: CONFIG, read: (p) => readFileSync(join(ROOT, p), "utf8") + (p === "server/shield/vendor/assistant/sensitive.py" ? "\n# edit\n" : "") });
  assert.notEqual(edited.workflow, base.workflow);
});

test("--print-versions matches what the build writes into every Nastavení", () => {
  for (const variant of [["--test"], ["--public"], ["--test", "--no-ai"]]) {
    const out = `${OUT}/${variant.join("")}`;
    rmSync(join(ROOT, out), { recursive: true, force: true });
    build(...variant, "--out", out);
    // The same --out: a --public build under test/out/ clears the Google Sheets IDs, so its settings differ.
    const printed = build(...variant, "--out", out, "--print-versions");
    const prompt = printed.match(/^prompt ([0-9a-f]{64})$/m)[1];
    const workflow = printed.match(/^workflow ([0-9a-f]{64})$/m)[1];
    const filter = printed.match(/^filter ([0-9a-f]{64}|\(none\))$/m)[1].replace("(none)", "");
    assert.equal(workflow, sha(printed.slice(0, printed.indexOf("\nprompt ") + 1).replace(/\n\n$/, "\n")), variant.join(" "));
    for (const file of ["1-prijem.json", "3-chyby.json"]) {
      const wf = JSON.parse(readFileSync(join(ROOT, out, file), "utf8"));
      const config = JSON.parse(wf.nodes.find((n) => n.name === "Nastavení").parameters.assignments.assignments[0].value);
      assert.deepEqual(config.versions, { prompt, workflow, filter }, `${variant.join(" ")} ${file}`);
      assert.equal(config.aiEnabled, !variant.includes("--no-ai"));
      // The test builds have the filter (AI off too); the public build has none until PUBLIC_SETTINGS.shield is on.
      const shield = !variant.includes("--public");
      assert.equal(config.shield, shield, `${variant.join(" ")} ${file}`);
      assert.equal(config.shieldUrl, shield ? "http://127.0.0.1:8077" : "http://shield:8077");
    }
    // versions.filter only in a filter build, and each build's prompt version is its own system text.
    const shield = !variant.includes("--public");
    assert.equal(filter, shield ? FILTER : "", variant.join(" "));
    assert.equal(prompt, shield ? SHIELD_PROMPT : PLAIN_PROMPT, variant.join(" "));
  }
  assert.throws(() => build("--no-ai", "--print-versions"), /--no-ai goes with --test or --public/);
  assert.throws(() => build("--test", "--sheets-fail", "--print-versions"), /--sheets-fail goes with --test --no-ai/);
  assert.throws(() => build("--test", "--sheets-local", "--print-versions"), /--sheets-local goes with --test --no-ai/);
  assert.throws(() => build("--public", "--no-ai", "--sheets-local", "--print-versions"), /--sheets-local goes with --test --no-ai/);
  assert.throws(() => build("--test", "--no-ai", "--sheets-local", "--sheets-fail", "--print-versions"), /cannot be combined/);
});

test("Google Sheets IDs: the server's two files in plain --public only; a local try of the public build clears both", () => {
  // The settings each variant would write, from --print-versions (it writes nothing): the manifest's config= line.
  const settingsOf = (...args) => JSON.parse(/^config=(.*)$/m.exec(build(...args, "--print-versions"))[1]);
  const pub = settingsOf("--public");
  const on = (config, key) => String(config[key] ?? "").trim() !== "";
  // PUBLIC_SETTINGS: both IDs or neither (server/www describes the two files together), two different files, and none
  // shared with the local build or the owner's local test files (sheets.test.js builds its public variant under
  // test/out/, where the IDs are cleared, so this is the check on the real ones).
  assert.equal(on(pub, "sheetsPrivateId"), on(pub, "sheetsPublicId"), "both IDs or neither");
  if (on(pub, "sheetsPrivateId")) assert.notEqual(pub.sheetsPrivateId.trim(), pub.sheetsPublicId.trim());
  assert.deepEqual(sheetsIdProblems(settingsOf(), pub), []);
  assert.deepEqual(sheetsIdProblems({ ...settingsOf(), ...LOCAL_TEST_SHEETS }, pub), []);
  // A --public build under test/out/ (with the filter on or not) never writes to the server's files: both IDs empty
  // in every Nastavení it writes, and neither ID anywhere in its files.
  const ids = [pub.sheetsPrivateId, pub.sheetsPublicId].map((id) => String(id ?? "").trim()).filter(Boolean);
  for (const flags of [["--public"], ["--public", "--shield-local"]]) {
    const out = `${OUT}/sheets${flags.join("")}`;
    rmSync(join(ROOT, out), { recursive: true, force: true });
    build(...flags, "--out", out);
    assert.deepEqual([settingsOf(...flags, "--out", out).sheetsPrivateId, settingsOf(...flags, "--out", out).sheetsPublicId], ["", ""], flags.join(" "));
    for (const file of readdirSync(join(ROOT, out))) {
      const text = readFileSync(join(ROOT, out, file), "utf8");
      for (const id of ids) assert.ok(!text.includes(id), `${flags.join(" ")} ${file} holds a server Sheets ID`);
      const wf = JSON.parse(text);
      for (const n of wf.nodes.filter((x) => x.type === "n8n-nodes-base.set" && x.name.startsWith("Nastavení"))) {
        const config = JSON.parse(n.parameters.assignments.assignments.find((a) => a.name === "config").value);
        assert.deepEqual([config.sheetsPrivateId, config.sheetsPublicId], ["", ""], `${flags.join(" ")} ${file}`);
      }
    }
  }
});

test("the build: uctenky typed, receipts in both branches, the seal flow, 168-hour clean-up of all four tables", () => {
  const read = (variant, file) => JSON.parse(readFileSync(join(ROOT, OUT, variant, file), "utf8"));
  for (const variant of ["--test", "--public"]) {
    const intake = read(variant, "1-prijem.json");
    const next = (from) => intake.connections[from].main[0].map((c) => c.node);
    // The personal-data filter: its nodes only in the test build, its two calls to the loopback service.
    const names = new Set(intake.nodes.map((n) => n.name));
    const filterNodes = ["Skryj osobní údaje", "Výsledek skrytí", "Skryto?", "Claude odpověděl?", "Vrať údaje", "Výsledek vrácení",
      "Filtr selhal?", "Upozornění (filtr)", "Ulož upozornění (filtr)"];
    for (const name of filterNodes) assert.equal(names.has(name), variant === "--test", `${variant} ${name}`);
    if (variant === "--test") {
      const url = (name) => intake.nodes.find((n) => n.name === name).parameters.url;
      assert.deepEqual([url("Skryj osobní údaje"), url("Vrať údaje")], ["http://127.0.0.1:8077/v1/hide", "http://127.0.0.1:8077/v1/restore"]);
      assert.deepEqual(next("Připrav AI"), ["Skryj osobní údaje"]);
    } else {
      assert.deepEqual(next("Připrav AI"), ["Claude"]);
    }
    assert.deepEqual(next("Ulož poptávku"), ["Účtenka"]);
    assert.deepEqual(next("Účtenka"), ["Zapiš účtenku"]);
    // The e-mails first; the Google Sheets copies (each behind its gate) hang below them, so they run last, and in the
    // local and test builds the Salesforce record below those (the public build has none). In a filter build the
    // filter's alert hangs lowest, so it runs after all of them.
    const local = variant !== "--public";
    const shield = variant === "--test";
    assert.deepEqual(next("Zapiš účtenku"), ["Poslat e-maily? (local)", "Soukromý list?", "Veřejný list?", ...(local ? ["Salesforce?"] : []), ...(shield ? ["Filtr selhal?"] : [])]);
    const y = (name) => intake.nodes.find((x) => x.name === name).position[1];
    assert.ok(y("Poslat e-maily? (local)") < y("Soukromý list?") && y("Soukromý list?") < y("Veřejný list?"));
    if (local) assert.ok(y("Veřejný list?") < y("Salesforce?"));
    if (shield) {
      assert.ok(y("Salesforce?") < y("Filtr selhal?"));
      assert.deepEqual([next("Filtr selhal?"), next("Upozornění (filtr)")], [["Upozornění (filtr)"], ["Ulož upozornění (filtr)"]]);
      assert.equal(intake.nodes.find((x) => x.name === "Ulož upozornění (filtr)").parameters.dataTableId.value, "odchozi_posta");
    }
    assert.deepEqual(next("Zapiš do Google Sheets"), ["Účtenka (Sheets)"]);
    assert.deepEqual(next("Účtenka (Sheets)"), ["Zapiš účtenku (Sheets)"]);
    assert.deepEqual(next("Zapiš účtenku (Sheets)"), ["Poslat e-maily? (google)"]);
    for (const name of ["Zapiš účtenku", "Zapiš účtenku (Sheets)"]) {
      const n = intake.nodes.find((x) => x.name === name);
      assert.equal(n.parameters.dataTableId.value, "uctenky");
      assert.ok(!n.parameters.options.optimizeBulk, "the insert must return the row");
    }
    const tables = read(variant, "0-tabulky.json");
    const columns = tables.nodes.find((n) => n.name === "Tabulka účtenek").parameters.columns.column;
    assert.deepEqual(Object.fromEntries(columns.map((c) => [c.name, c.type])), { v: "number", path: "string", reason: "string", model: "string", fallback: "boolean", category: "string", priority: "string", checks: "string", ares_found: "boolean", prompt: "string", workflow: "string" });
    const seal = read(variant, "5-pecet.json");
    const get = seal.nodes.find((n) => n.name === "Účtenky dne");
    assert.equal(get.typeVersion, 1.1);
    assert.equal(get.parameters.matchType, "allConditions");
    assert.deepEqual(get.parameters.filters.conditions.map((c) => [c.keyName, c.condition]), [["createdAt", "gte"], ["createdAt", "lt"]]);
    assert.equal(get.alwaysOutputData, true);
    const hooks = seal.nodes.filter((n) => n.type === "n8n-nodes-base.webhook");
    assert.deepEqual(hooks.map((n) => [n.parameters.path, n.disabled === true]), [["pecet-dne", false], ["pecet-test", variant !== "--test"]]);
    // No run of the seal keeps the receipt rows it read, a failed one included (they would outlive the 168 hours).
    const { saveDataSuccessExecution, saveDataErrorExecution, saveManualExecutions, errorWorkflow } = seal.settings;
    assert.deepEqual({ saveDataSuccessExecution, saveDataErrorExecution, saveManualExecutions, errorWorkflow }, { saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, errorWorkflow: "LeadErrors000001" });
  }
  const cleanup = read("--public", "4-uklid.json");
  const purges = cleanup.nodes.filter((n) => n.parameters.operation === "deleteRows");
  assert.deepEqual(purges.map((n) => n.parameters.dataTableId.value), ["poptavky", "odchozi_posta", "ai_volani", "uctenky"]);
  for (const n of purges) {
    assert.equal(n.parameters.matchType, "allConditions");
    assert.deepEqual(n.parameters.filters.conditions, [{ keyName: "createdAt", condition: "lt", keyValue: "={{ $now.minus({ hours: 168 }).toISO() }}" }]);
  }
});
