// npm run validate: static check of workflows/*.json (and of the test build in test/out/workflows/, the local tries of
// the public build in test/out/workflows-public*/, which count as test builds, and the public demo build in
// server/workflows/, when there are) against the installed n8n code, without starting n8n. For every node: the type and version exist, required
// parameters are set, and no top-level parameter is unknown for that version (nested typos are not caught); every
// connection points at a node that exists; every Code node's code compiles (two inlined modules declaring the same
// name would not). In workflows/ and server/workflows/ (the builds that get published) every test webhook (path
// ending in -test, no authentication) must be a disabled node, and 5-pecet.json's only enabled webhook is pecet-dne.
// In every build, no Google Sheets node after "Ulož poptávku" or in the clean-up runs without its gate, the IF node
// that stops it while the file's ID is empty (scripts/google-gate.js), and in the intake each gated copy has an
// error output, so a Google error cannot fail the run. The builds that get published never point at the
// --sheets-fail test file, and no test build holds the server's two Sheets IDs. No settings node writes both copies to the same file, and the local build shares no file
// with the public one. The public pages (server/www/soukromi.html and index.html) describe the Google Sheets copy
// exactly when the public build has both IDs set (their Google passages wait in <!-- sheets-copy: ... --> comments
// while it is off; deploy.sh runs this right after the public build). The Salesforce record (scripts/salesforce-gate.js):
// no Salesforce node in server/workflows, every other one behind its gate with an error output, no retry, the
// "Salesforce (demo)" OAuth2 credential, and never the --salesforce-fail field in a build that gets published. The
// personal-data filter (scripts/shield-gate.js) in every intake: with the filter on, the message reaches Claude only
// through "Skryto?" and the retry loop, the filter calls go to the folder's own address, and the build carries the
// vendored filter's hash; workflows/ always has the filter, server/workflows/ only while PUBLIC_SETTINGS.shield is
// true; and in the builds that get published Claude calls the real API with the Anthropic credential (no
// --claude-stub or --shield-down output). The intake's canvas (scripts/check-layout.js): no two nodes or names
// overlap, every sticky note holds a node whole or stays off it, no wire runs through a node or over a note's text,
// and each node sits in its own stage's frame (INTAKE_STAGES in build.js). server/workflows/ keeps the canvas it was
// deployed with: while that canvas predates the stage frames its layout findings are printed as notes, and once
// deploy.sh rebuilds it they fail like everywhere else. A local try in test/out/workflows-public* built by an older
// build.js fails too, and so stops deploy.sh, until it is rebuilt or deleted. Exits 1 on any problem.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./env.js";
import { googleGateProblems, LOCAL_TEST_SHEETS, sameSheetFile, sharedSheetFiles, SHEETS_FAIL_ID } from "./google-gate.js";
import { SALESFORCE_FAIL_FIELD, salesforceProblems } from "./salesforce-gate.js";
import { dirKind, shieldProblems } from "./shield-gate.js";
import { intakeLayoutFindings } from "./check-layout.js";
import { INTAKE_STAGES } from "./build.js";

const require = createRequire(join(ROOT, "package.json"));
const { NodeHelpers, safeParseWorkflowStructure } = require("n8n-workflow");
// The node lists are not in the packages' "exports", so they are read as files.
const nodeList = (pkg) => JSON.parse(readFileSync(join(ROOT, "node_modules", pkg, "dist", "types", "nodes.json"), "utf8"));
const AsyncFunction = (async () => {}).constructor;
const base = nodeList("n8n-nodes-base");
const langchain = nodeList("@n8n/n8n-nodes-langchain");

function describe(type, version) {
  const lc = "@n8n/n8n-nodes-langchain.";
  const [list, name] = type.startsWith(lc) ? [langchain, type.slice(lc.length)] : [base, type.slice("n8n-nodes-base.".length)];
  return list.find((n) => n.name === name && (Array.isArray(n.version) ? n.version.includes(version) : n.version === version));
}

/** The `config` object of a "Nastavení" settings node, or null. */
function configOf(node) {
  const a = node?.parameters?.assignments?.assignments?.find((x) => x.name === "config");
  try { return a ? JSON.parse(a.value) : null; } catch { return null; }
}

// The personal-data filter's references: the hash every build with the filter must carry, and whether the public
// build may have the filter at all (PUBLIC_SETTINGS.shield, which build.js keeps to itself; --print-versions prints
// "filter (none)" for a build without it and writes nothing).
const shieldSetup = [];
let FILTER = "";
try {
  FILTER = String(JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter ?? "");
} catch (e) {
  shieldSetup.push(`server/shield/SOURCE.json: ${e.message}`);
}
if (!shieldSetup.length && !/^[0-9a-f]{64}$/.test(FILTER)) shieldSetup.push('server/shield/SOURCE.json has no 64-hex "filter": run node scripts/sync-shield.js');
let PUBLIC_SHIELD = false;
// The server's two Google Sheets IDs (PUBLIC_SETTINGS, from the same printout's config= line): no test build may hold
// them, since a local try loaded with load.js --from would copy its leads into the server's files.
let SERVER_SHEETS = [];
try {
  const printed = execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), "--public", "--print-versions"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const m = /^filter ([0-9a-f]{64}|\(none\))$/m.exec(printed);
  if (m) PUBLIC_SHIELD = m[1] !== "(none)";
  else shieldSetup.push("node scripts/build.js --public --print-versions printed no filter line");
  const settings = /^config=(\{.*\})$/m.exec(printed);
  if (settings) SERVER_SHEETS = ["sheetsPrivateId", "sheetsPublicId"].map((key) => String(JSON.parse(settings[1])[key] ?? "").trim()).filter(Boolean);
  else shieldSetup.push("node scripts/build.js --public --print-versions printed no config line");
} catch (e) {
  shieldSetup.push(`node scripts/build.js --public --print-versions failed: ${(/^\w*Error: .*$/m.exec(String(e.stderr ?? "")) ?? [e.message])[0]}`);
}

let problems = 0;
// test/out/workflows-public*: local tries of the public build (--public --out test/out/<dir>), checked as test builds.
const publicTries = existsSync(join(ROOT, "test", "out"))
  ? readdirSync(join(ROOT, "test", "out"), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("workflows-public")).map((e) => `test/out/${e.name}`).sort()
  : [];
const dirs = ["workflows", "test/out/workflows", ...publicTries, "server/workflows"].filter((d) => existsSync(join(ROOT, d)));
for (const [d, file] of dirs.flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith(".json")).map((f) => [d, f]))) {
  const wf = JSON.parse(readFileSync(join(ROOT, d, file), "utf8"));
  const kind = dirKind(d); // "local", "server" or "test"
  const bad = [];
  const structure = safeParseWorkflowStructure(wf);
  if (!structure.success) bad.push(`structure: ${JSON.stringify(structure.issues)}`);
  for (const node of wf.nodes) {
    const d = describe(node.type, node.typeVersion);
    if (!d) { bad.push(`${node.name}: unknown ${node.type}@${node.typeVersion}`); continue; }
    const params = NodeHelpers.getNodeParameters(d.properties, node.parameters, true, false, node, d);
    const issues = NodeHelpers.getNodeParametersIssues(d.properties, { ...node, parameters: params }, d);
    if (issues) bad.push(`${node.name}: ${JSON.stringify(issues.parameters ?? issues)}`);
    const known = NodeHelpers.getNodeParameters(d.properties, node.parameters, true, true, node, d) || {};
    const unknown = Object.keys(node.parameters).filter((k) => !(k in known));
    if (unknown.length) bad.push(`${node.name}: unknown parameters ${unknown.join(", ")}`);
  }
  for (const target of Object.values(wf.connections).flatMap((c) => Object.values(c).flat(2)))
    if (!wf.nodes.some((n) => n.name === target.node)) bad.push(`connection to missing node "${target.node}"`);
  // n8n runs a Code node's code as the body of an async function.
  for (const node of wf.nodes.filter((n) => n.type === "n8n-nodes-base.code")) {
    try { new AsyncFunction(node.parameters.jsCode); } catch (e) { bad.push(`${node.name}: the code does not compile: ${e.message}`); }
  }
  bad.push(...googleGateProblems(wf));
  bad.push(...salesforceProblems(wf, { publicBuild: d === "server/workflows" }));
  // Returns nothing for a workflow without AI or filter nodes, so every file goes through it.
  bad.push(...shieldProblems(wf, { kind, filter: FILTER, publicShield: PUBLIC_SHIELD }));
  for (const n of wf.nodes.filter((n) => n.type === "n8n-nodes-base.set" && n.name.startsWith("Nastavení"))) {
    const problem = sameSheetFile(configOf(n), n.name);
    if (problem) bad.push(problem);
  }
  if (kind === "test" && SERVER_SHEETS.some((id) => JSON.stringify(wf).includes(id))) {
    bad.push("holds one of the server's Google Sheets IDs (PUBLIC_SETTINGS): a local try must never write to the server's files; rebuild it (build.js clears them for --public --out test/out/<dir>)");
  }
  if (kind !== "test") {
    if (JSON.stringify(wf).includes(SHEETS_FAIL_ID)) bad.push("points at the --sheets-fail test file: rebuild without --sheets-fail");
    if (JSON.stringify(wf).includes(SALESFORCE_FAIL_FIELD)) bad.push("holds the --salesforce-fail test field: rebuild without --salesforce-fail");
    if (d === "server/workflows" && Object.values(LOCAL_TEST_SHEETS).some((id) => JSON.stringify(wf).includes(id))) bad.push("points at a --sheets-local test file (LOCAL_TEST_SHEETS): the server copies only into its own files");
    const hooks = wf.nodes.filter((n) => n.type === "n8n-nodes-base.webhook");
    for (const n of hooks) if (/-test$/.test(n.parameters.path) && n.disabled !== true) bad.push(`${n.name}: test webhook ${n.parameters.path} is enabled in a build that gets published`);
    if (file === "5-pecet.json") {
      const open = hooks.filter((n) => n.disabled !== true).map((n) => n.parameters.path);
      if (open.join(",") !== "pecet-dne") bad.push(`enabled webhooks ${JSON.stringify(open)}, expected only pecet-dne`);
    }
  }
  // The live public copy's findings are only notes while its canvas predates the stage frames (see the header).
  const { failures, notes } = file === "1-prijem.json" ? intakeLayoutFindings(wf, { stages: INTAKE_STAGES, live: d === "server/workflows" }) : { failures: [], notes: [] };
  bad.push(...failures);
  problems += bad.length;
  const state = bad.length ? "PROBLEMS" : notes.length ? `ok (${notes.length} layout ${notes.length === 1 ? "note" : "notes"})` : "ok";
  console.log(`${`${d}/${file}`.padEnd(48)} ${wf.nodes.length} nodes  ${state}`);
  for (const b of bad) console.log(`  - ${b}`);
  for (const n of notes) console.log(`  note: ${n}`);
  if (bad.length && publicTries.includes(d)) console.log(`  (${d} is a local try: rebuild it with the build.js command that made it, or delete the folder)`);
}

// Across the builds: the Google Sheets IDs, and the public pages against the public build (README.md, "Google Sheets
// copy"). HTML comments do not count, so the passages kept in <!-- sheets-copy: ... --> are not shown.
const intakeConfig = (dir) => {
  const file = join(ROOT, dir, "1-prijem.json");
  if (!existsSync(file)) return null;
  const node = JSON.parse(readFileSync(file, "utf8")).nodes.find((n) => n.name === "Nastavení");
  return node ? configOf(node) : null;
};
const across = sharedSheetFiles(intakeConfig("workflows"), intakeConfig("server/workflows"));
const pub = intakeConfig("server/workflows");
if (pub && ![pub.sheetsPrivateId, pub.sheetsPublicId].includes(SHEETS_FAIL_ID)) {
  const on = (key) => String(pub[key] ?? "").trim() !== "";
  if (on("sheetsPrivateId") !== on("sheetsPublicId")) across.push("server/workflows: set sheetsPrivateId and sheetsPublicId both or neither; server/www describes the two files together");
  const shown = (page) => readFileSync(join(ROOT, "server", "www", page), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const pages = { "soukromi.html": shown("soukromi.html"), "index.html": shown("index.html") };
  if (on("sheetsPrivateId") || on("sheetsPublicId")) {
    const needles = [["soukromi.html", "<b>Soukromou tabulku</b>"], ["soukromi.html", "<b>Veřejný přehled</b>"], ["soukromi.html", "Google Ireland Limited"], ["soukromi.html", "historii verzí"], ["index.html", "Google Sheets"]];
    for (const [page, needle] of needles) {
      if (!pages[page].includes(needle)) across.push(`server/www/${page} does not show "${needle}", but the public build has the Google Sheets copy on: remove the <!-- sheets-copy: and --> markers around its passages`);
    }
  } else {
    for (const page of Object.keys(pages)) {
      if (pages[page].includes("Google")) across.push(`server/www/${page} mentions Google outside a <!-- sheets-copy: ... --> comment, but the public build has the Google Sheets copy off`);
    }
  }
}
problems += across.length;
console.log(`${"Google Sheets IDs and server/www pages".padEnd(48)} ${across.length ? "PROBLEMS" : "ok"}`);
for (const b of across) console.log(`  - ${b}`);
problems += shieldSetup.length;
const shieldState = `filter ${FILTER ? FILTER.slice(0, 12) : "(none)"}, PUBLIC_SETTINGS.shield ${PUBLIC_SHIELD}`;
console.log(`${"Filter hash and PUBLIC_SETTINGS.shield".padEnd(48)} ${shieldSetup.length ? "PROBLEMS" : "ok"} (${shieldState})`);
for (const b of shieldSetup) console.log(`  - ${b}`);
process.exit(problems ? 1 : 0);
