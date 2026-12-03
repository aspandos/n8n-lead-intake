// npm run build: writes the importable workflows to workflows/*.json. Each Code node gets the logic modules it
// needs (src/logic, pasted by inline.js) followed by its own glue code (src/nodes); the rest is node wiring.
// npm run build -- --test writes the same workflows with the test webhooks switched on to test/out/workflows/
// (git-ignored). In the normal build those webhooks are disabled nodes, so publishing never opens them.
// npm run build -- --public writes the public demo server's variant to server/workflows/ (see server/README.md):
// a form with no name or e-mail that shows the visitor the result, Haiku with a daily cap, and a daily clean-up.
// --no-ai (with --test or --public) builds with aiEnabled: false, for free local runs of the live path; deploy.sh
// always rebuilds plain --public. --print-versions prints the build manifest and the prompt and workflow versions
// (DESIGN-RECEIPTS.md section 4.10) and writes nothing. --out <dir> writes elsewhere (the unit tests use it).
// --sheets-fail (with --test --no-ai or --public --no-ai) points both Google Sheets copies at a file that does not
// exist, for the free local check that a failed copy changes nothing (test/e2e.js --sheets-fail).
// --sheets-local (with --test --no-ai) points them at the owner's two local test files (LOCAL_TEST_SHEETS in
// google-gate.js), for the free local check that a real copy reaches Google (test/e2e.js --sheets-local).
// --salesforce (with --test --no-ai) switches the Salesforce record on in the test build, for the local check that a
// real Lead reaches the owner's org (test/e2e.js --salesforce); --salesforce-fail does the same with a field no org
// has, so Salesforce refuses the record and the alert row must appear (test/e2e.js --salesforce-fail). The public
// build has no Salesforce node at all.
// --haiku (with --test, AI on) uses the public server's model and its fallback setting in the test build, so the
// measurement in test/eval/ (node test/eval/run.js) scores the model the public demo runs. Billed: every lead calls Claude.
// The personal-data filter (DESIGN-SHIELD.md; setting `shield`): the local and test builds send the message through
// the filter service (server/shield/, npm run shield) before Claude; the public build has no filter nodes until
// PUBLIC_SETTINGS.shield is switched on. Free test flags, none of whose output may land in workflows/ or
// server/workflows/:
// --claude-stub <port> (with --test, or with --public --out test/out/<dir>) points the Claude node at
// http://127.0.0.1:<port>/v1/messages without the credential, so no key leaves n8n (test/e2e.js runs the stub);
// --shield-down (with --test) points the filter at a closed port, to see every AI lead fail closed to the rules;
// --shield-local (with --public --out test/out/<dir>) builds the public variant with the filter on and the local
// filter address, to try it locally (node scripts/load.js --from test/out/<dir>).
// --public --out writes only under test/out/, and that copy never writes to the server's Google Sheets files (both
// IDs are cleared): a local try must not reach them.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeCode } from "./inline.js";
import { footprint } from "./check-layout.js";
import { ROOT } from "./env.js";
import { documentIdExpression, gateExpression, LOCAL_TEST_SHEETS, SHEETS_FAIL_ID, sheetsIdProblems } from "./google-gate.js";
import { SALESFORCE_CREDENTIAL, SALESFORCE_FAIL_FIELD, salesforceGateExpression } from "./salesforce-gate.js";
import { TRIAGE_SCHEMA, TRIAGE_SYSTEM, triageSystem } from "../src/logic/claude.js";

const argValue = (flag) => {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : undefined;
};
/** Whether `path` is inside `folder` (not the folder itself). */
const inside = (path, folder) => {
  const rel = relative(folder, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const samePath = (a, b) => relative(a, b) === "";
const TEST = process.argv.includes("--test");
const PUBLIC = process.argv.includes("--public");
const NO_AI = process.argv.includes("--no-ai");
const SHEETS_FAIL = process.argv.includes("--sheets-fail");
const SHEETS_LOCAL = process.argv.includes("--sheets-local");
const SALESFORCE = process.argv.includes("--salesforce");
const SALESFORCE_FAIL = process.argv.includes("--salesforce-fail");
const PRINT_VERSIONS = process.argv.includes("--print-versions");
const HAIKU = process.argv.includes("--haiku");
const CLAUDE_STUB = process.argv.includes("--claude-stub");
const CLAUDE_STUB_PORT = argValue("--claude-stub");
const SHIELD_DOWN = process.argv.includes("--shield-down");
const SHIELD_LOCAL = process.argv.includes("--shield-local");
const OUT_DIR = argValue("--out");
if (process.argv.includes("--out") && (OUT_DIR === undefined || OUT_DIR.startsWith("--"))) throw new Error("--out needs a folder");
const OUT_IN_TEST_OUT = OUT_DIR !== undefined && inside(resolve(ROOT, OUT_DIR), resolve(ROOT, "test", "out"));
if (TEST && PUBLIC) throw new Error("--test and --public cannot be combined");
// A public build outside server/workflows/ is a local try: never a folder that gets loaded or deployed by default.
if (PUBLIC && OUT_DIR !== undefined && !OUT_IN_TEST_OUT) throw new Error("--public --out writes only under test/out/ (plain --public writes server/workflows/)");
if (CLAUDE_STUB && !/^[1-9]\d{0,4}$/.test(CLAUDE_STUB_PORT ?? "")) throw new Error("--claude-stub needs a port, e.g. --claude-stub 8091");
if (CLAUDE_STUB && Number(CLAUDE_STUB_PORT) > 65535) throw new Error("--claude-stub needs a port from 1 to 65535");
if (CLAUDE_STUB && !(TEST || (PUBLIC && OUT_IN_TEST_OUT))) throw new Error("--claude-stub goes with --test, or with --public --out test/out/<dir>: a build that gets published always calls the real API");
if (SHIELD_DOWN && !TEST) throw new Error("--shield-down goes with --test: it points the filter at a closed port to test failing closed");
if (SHIELD_LOCAL && !(PUBLIC && OUT_IN_TEST_OUT)) throw new Error("--shield-local goes with --public --out test/out/<dir>: a local try of the public variant with the filter on");
const OUT_REL = OUT_DIR ? OUT_DIR.replace(/\\/g, "/") : TEST ? "test/out/workflows" : PUBLIC ? "server/workflows" : "workflows";
// The test-only variants never land where npm run load or deploy.sh would pick them up.
if ((CLAUDE_STUB || SHIELD_DOWN || SHIELD_LOCAL) && [join(ROOT, "workflows"), join(ROOT, "server", "workflows")].some((dir) => samePath(dir, resolve(ROOT, OUT_REL)) || inside(resolve(ROOT, OUT_REL), dir))) {
  throw new Error("--claude-stub, --shield-down and --shield-local builds never go to workflows/ or server/workflows/: use --test or --out test/out/<dir>");
}
if (HAIKU && !(TEST && !NO_AI)) throw new Error("--haiku goes with --test and the AI on: it scores the public demo's model on the test webhook");
if (NO_AI && !TEST && !PUBLIC) throw new Error("--no-ai goes with --test or --public; the normal build keeps the AI step on");
if (SHEETS_FAIL && !NO_AI) throw new Error("--sheets-fail goes with --test --no-ai or --public --no-ai, so its check can never call Claude");
if (SHEETS_LOCAL && !(TEST && NO_AI)) throw new Error("--sheets-local goes with --test --no-ai, so its check can never call Claude or reach the server's files");
if (SHEETS_LOCAL && SHEETS_FAIL) throw new Error("--sheets-local and --sheets-fail cannot be combined");
for (const [on, flag] of [[SALESFORCE, "--salesforce"], [SALESFORCE_FAIL, "--salesforce-fail"]]) {
  if (on && !(TEST && NO_AI)) throw new Error(`${flag} goes with --test --no-ai, so its check can never call Claude; the public build has no Salesforce record`);
}
if (SALESFORCE && SALESFORCE_FAIL) throw new Error("--salesforce and --salesforce-fail cannot be combined");
if ((SALESFORCE || SALESFORCE_FAIL) && (SHEETS_FAIL || SHEETS_LOCAL)) throw new Error("the --salesforce and --sheets checks count different alerts; build and run them separately");

// --- settings: the same in the "Nastavení" node of flows 1, 2 and 3; change them here, then build and load ----------
const DEFAULTS = {
  company: "Demo s.r.o.",
  teamEmail: "tym@example.com",
  output: "local", // local: n8n Data Tables (no accounts needed); google: Google Sheets and Gmail
  aiEnabled: true,
  model: "claude-opus-5-5",
  serverFallback: true, // the API's server-side fallback model on refusals (Opus and Fable; Haiku has none)
  aiDailyCap: 0, // at most this many AI calls a day from the live form (counted in ai_volani), the rest by the rules; 0 = no cap
  publicDemo: false, // the public server's form: no name or e-mail, the result shown to the visitor
  sheetUrl: "", // output: google only: the sheet that replaces the Data Tables
  // A copy of each stored lead in Google Sheets, on top of the Data Tables (README.md, "Kopie do Google Sheets"): the
  // ID of each file, the part of its address between /d/ and /edit. Empty: that copy and its clean-up never run.
  // Here only separate test files for local tries: the server's files go in PUBLIC_SETTINGS, and the build refuses
  // the same file in both (local rows hold names and e-mails, and the local build has no clean-up).
  sheetsPrivateId: "", // the team's file: the stored lead row plus the receipt number
  sheetsPublicId: "", // anyone with the link can view: hour, category, priority, Claude or the rules, receipt number
  siteUrl: "", // the public demo's address (https://...), for the public sheet's /overeni links; empty: the path only
  // One Lead per stored lead in the owner's Salesforce org (README.md, "Záznam v Salesforce"), without name, e-mail or
  // message text. Local build only: the public build has no Salesforce node, and the test build switches it off.
  salesforceEnabled: true,
  // The personal-data filter before Claude (DESIGN-SHIELD.md): the message goes to the filter service first, Claude
  // reads stand-ins such as [jméno A], and if the filter fails nothing goes to Claude and the rules sort the lead.
  // The local and test builds always have it; there is no setting that sends raw text to Claude in them. The URL is
  // written into the two HTTP nodes at build time, so an edit of "Nastavení" in the editor cannot redirect it.
  shield: true,
  shieldUrl: "http://127.0.0.1:8077",
};
// The public demo server: the cheap model with a daily cap, on top of the Anthropic workspace's monthly spend limit.
// The Google Sheets copy goes here too, both IDs or neither (server/www describes the two files together; npm run
// validate checks the pages against them): sheetsPrivateId, sheetsPublicId and siteUrl ("https://<DEMO_HOST>").
const PUBLIC_SETTINGS = {
  model: "claude-haiku-5-5",
  serverFallback: false,
  aiDailyCap: 150,
  publicDemo: true,
  // The owner's two files (set up 4 Nov 2026): "Poptávky demo (soukromé)" and "Poptávky demo (veřejný přehled)".
  sheetsPrivateId: "1GrTiqvvKzlqoSskBmIBtkUFNzItTxRVr1XX9bvU0V34",
  sheetsPublicId: "1bRJI8Dj0swH7VJEI63ESbrfgdO65mxv5iN1DD8HRLTo",
  // demo.aspandos.com since 11 Nov 2026; rows written before the next full deploy link the sslip.io name, which
  // redirects there.
  siteUrl: "https://demo.aspandos.com",
  // No Salesforce on the server (its nodes are left out of the public build): it needs the owner's yes, a privacy-notice
  // change and a JWT credential, since the OAuth sign-in's browser redirect cannot pass nginx.
  salesforceEnabled: false,
  // Off until the owner's yes: switching it on goes with the notice passage in server/www/soukromi.html (DESIGN-SHIELD.md
  // section 7) and the server kit (the shield container on an internal network). Off, the public build has no filter
  // nodes and the same prompt text and prompt version as before the filter existed.
  shield: false,
  shieldUrl: "http://shield:8077",
};
// --shield-down: a port nothing listens on, so every hide fails as request_failed.
const SHIELD_DOWN_URL = "http://127.0.0.1:9";
// The same Google file in both copies, or in the local and the public build, is refused before anything is built.
for (const problem of sheetsIdProblems(DEFAULTS, { ...DEFAULTS, ...PUBLIC_SETTINGS })) throw new Error(problem);
for (const problem of sheetsIdProblems({ ...DEFAULTS, ...LOCAL_TEST_SHEETS }, { ...DEFAULTS, ...PUBLIC_SETTINGS })) throw new Error(`LOCAL_TEST_SHEETS: ${problem}`);
const CONFIG = {
  ...DEFAULTS,
  ...(PUBLIC ? PUBLIC_SETTINGS : {}),
  ...(NO_AI ? { aiEnabled: false } : {}),
  // The test build never copies to Google or Salesforce: the e2e leads must not land in the owner's files or org.
  ...(TEST ? { sheetsPrivateId: "", sheetsPublicId: "", salesforceEnabled: false } : {}),
  ...(SHEETS_FAIL ? { sheetsPrivateId: SHEETS_FAIL_ID, sheetsPublicId: SHEETS_FAIL_ID } : {}),
  ...(SHEETS_LOCAL ? LOCAL_TEST_SHEETS : {}),
  ...(SALESFORCE || SALESFORCE_FAIL ? { salesforceEnabled: true } : {}),
  ...(HAIKU ? { model: PUBLIC_SETTINGS.model, serverFallback: PUBLIC_SETTINGS.serverFallback } : {}),
  // A public build under test/out/ is a local try: it must never write to the server's Google files.
  ...(PUBLIC && OUT_DIR !== undefined ? { sheetsPrivateId: "", sheetsPublicId: "" } : {}),
  ...(SHIELD_DOWN ? { shieldUrl: SHIELD_DOWN_URL } : {}),
  ...(SHIELD_LOCAL ? { shield: true, shieldUrl: DEFAULTS.shieldUrl } : {}),
};
const SHIELD = CONFIG.shield === true;
const KEEP_HOURS = 168; // the public demo deletes stored rows older than this (7 days; hours, so DST cannot shift it)
const ANTHROPIC_CREDENTIAL = { id: "AnthropicDemo001", name: "Anthropic (demo)" };
// The Google service account (n8n type "Google Service Account API") the Sheets copies sign in with. load.js imports
// it empty from credentials/google-empty.json; the owner fills it in the editor (README.md).
const GOOGLE_CREDENTIAL = { id: "GoogleSheets0001", name: "Google Sheets (demo)" };
const TABLE_LEADS = "poptavky";
const TABLE_OUTBOX = "odchozi_posta";
const TABLE_AI = "ai_volani"; // one row per AI call from the live form, for the daily cap
const TABLE_RECEIPTS = "uctenky"; // one decision receipt per stored lead (DESIGN-RECEIPTS.md section 4.1)

// --- versions (DESIGN-RECEIPTS.md section 4.10): every receipt names the prompt and the build that made it --------
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** JSON with every object's keys sorted. */
const sortedJson = (x) =>
  JSON.stringify(x, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

/**
 * The prompt version: the system prompt and the output schema, which is what a reader means by "the prompt". Each
 * build hashes its own system text (triageSystem({ shield }) of its settings).
 */
export const promptVersion = (system = TRIAGE_SYSTEM, schema = TRIAGE_SCHEMA) => sha256(`${system}\n${JSON.stringify(schema)}`);

/** The vendored filter's hash from server/shield/SOURCE.json (scripts/sync-shield.js writes it, server.py checks it). */
export function shieldFilterHash(root = ROOT) {
  const filter = JSON.parse(readFileSync(join(root, "server", "shield", "SOURCE.json"), "utf8")).filter;
  if (typeof filter !== "string" || !/^[0-9a-f]{64}$/.test(filter)) throw new Error("server/shield/SOURCE.json has no filter hash: run node scripts/sync-shield.js");
  return filter;
}

/**
 * The files whose content defines the build's behaviour: src/logic, src/nodes, build.js and inline.js, and the
 * personal-data filter service with its vendored copy (server/shield/, without its tests and without bytecode).
 */
export function sourceFiles(root = ROOT) {
  const list = [];
  for (const dir of ["src/logic", "src/nodes"]) {
    for (const name of readdirSync(join(root, dir), { recursive: true })) {
      const rel = `${dir}/${String(name).replace(/\\/g, "/")}`;
      if (statSync(join(root, rel)).isFile()) list.push(rel);
    }
  }
  const shieldDir = "server/shield";
  for (const name of readdirSync(join(root, shieldDir), { recursive: true })) {
    const rel = String(name).replace(/\\/g, "/");
    const parts = rel.split("/");
    if (parts[0] === "tests" || parts.includes("__pycache__") || rel.endsWith(".pyc")) continue;
    if (statSync(join(root, shieldDir, rel)).isFile()) list.push(`${shieldDir}/${rel}`);
  }
  return [...list, "scripts/build.js", "scripts/inline.js"].sort();
}

/** The build manifest; the workflow version is its SHA-256. `files` is [{ path, text }]. */
export function workflowManifest({ variant, config, n8nVersion, files }) {
  const lines = ["lead-intake-build/1", `variant=${variant}`, `n8n=${n8nVersion}`, `config=${sortedJson(config)}`];
  for (const { path, text } of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    lines.push(`${sha256(text.replace(/\r\n/g, "\n"))}  ${path}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * { manifest, prompt, workflow, filter } for a variant ("local", "test" or "public", plus suffixes such as "-no-ai",
 * "-sheets-fail" or "-shield-local"). The prompt version is the variant's own system text; `filter` is the vendored
 * filter's hash in a build with the filter (config.shield) and "" without it.
 */
export function buildVersions({ variant, config, root = ROOT, read = (path) => readFileSync(join(root, path), "utf8") }) {
  const n8nVersion = JSON.parse(readFileSync(join(root, "node_modules", "n8n", "package.json"), "utf8")).version;
  const manifest = workflowManifest({ variant, config, n8nVersion, files: sourceFiles(root).map((path) => ({ path, text: read(path) })) });
  const shield = config?.shield === true;
  return { manifest, prompt: promptVersion(triageSystem({ shield })), workflow: sha256(manifest), filter: shield ? shieldFilterHash(root) : "" };
}

const VARIANT = `${TEST ? "test" : PUBLIC ? "public" : "local"}${NO_AI ? "-no-ai" : ""}${SHEETS_FAIL ? "-sheets-fail" : ""}${SHEETS_LOCAL ? "-sheets-local" : ""}${SALESFORCE ? "-salesforce" : ""}${SALESFORCE_FAIL ? "-salesforce-fail" : ""}${HAIKU ? "-haiku" : ""}${SHIELD_LOCAL ? "-shield-local" : ""}${SHIELD_DOWN ? "-shield-down" : ""}${CLAUDE_STUB ? "-claude-stub" : ""}`;
let VERSIONS = null; // set by main(): { prompt, workflow, filter }

// --- helpers ------------------------------------------------------------------------------------------------------
const uuid = (seed) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const codeFor = (file, args = null) => nodeCode(file, ROOT, args);

class Flow {
  constructor(id, name) {
    this.id = id;
    this.name = name;
    this.nodes = [];
    this.connections = {};
  }
  add(name, type, typeVersion, position, parameters, extra = {}) {
    this.nodes.push({ parameters, id: uuid(`${this.id}/${name}`), name, type, typeVersion, position, ...extra });
    return name;
  }
  /** from -> to; `output` picks the output of an IF (0 true, 1 false) or Switch. */
  link(from, to, output = 0) {
    const outs = (this.connections[from] ??= { main: [] }).main;
    while (outs.length <= output) outs.push([]);
    outs[output].push({ node: to, type: "main", index: 0 });
  }
  note(name, position, content, width = 360, height = 160, color = 7) {
    this.add(name, "n8n-nodes-base.stickyNote", 1, position, { content, height, width, color });
  }
  json(settings = {}) {
    return {
      id: this.id,
      name: this.name,
      active: false,
      nodes: this.nodes,
      connections: this.connections,
      // Successful runs keep no data (it would hold every submission for n8n's 14-day pruning window); failed runs
      // keep theirs, so the error alert's link shows what went wrong. Runs started by hand in the editor are kept.
      settings: {
        executionOrder: "v1",
        timezone: "Europe/Prague",
        saveManualExecutions: true,
        saveDataSuccessExecution: "none",
        saveDataErrorExecution: "all",
        ...settings,
      },
      pinData: {},
      tags: [],
    };
  }
}

// --- node factories (n8n 2.45.7 shapes) ---------------------------------------------------------------------------
const settingsNode = (f, pos, extraAssignments = [], name = "Nastavení") =>
  f.add(name, "n8n-nodes-base.set", 3.4, pos, {
    mode: "manual",
    assignments: {
      assignments: [
        { id: uuid(name === "Nastavení" ? `${f.id}/cfg` : `${f.id}/${name}/cfg`), name: "config", type: "object", value: JSON.stringify({ ...CONFIG, versions: VERSIONS }, null, 2) },
        ...extraAssignments,
      ],
    },
    includeOtherFields: true,
    options: {},
  });

/** A Code node; `args` (plain JSON) reaches its glue code as NODE, for one src/nodes file used by several nodes. */
const code = (f, name, pos, file, args = null) =>
  f.add(name, "n8n-nodes-base.code", 2, pos, { mode: "runOnceForAllItems", jsCode: codeFor(file, args) });

const ifTrue = (f, name, pos, expression) =>
  f.add(name, "n8n-nodes-base.if", 2.2, pos, {
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
      conditions: [{
        id: uuid(`${f.id}/${name}/c`),
        leftValue: expression,
        rightValue: "",
        operator: { type: "boolean", operation: "true", singleValue: true },
      }],
      combinator: "and",
    },
    options: {},
  });

/** Switch on a string field; outputs in the order of `values`. */
const switchOn = (f, name, pos, expression, values) =>
  f.add(name, "n8n-nodes-base.switch", 3.2, pos, {
    rules: {
      values: values.map((v) => ({
        conditions: {
          options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
          conditions: [{
            id: uuid(`${f.id}/${name}/${v}`),
            leftValue: expression,
            rightValue: v,
            operator: { type: "string", operation: "equals" },
          }],
          combinator: "and",
        },
        renameOutput: true,
        outputKey: v,
      })),
    },
    options: {},
  });

const webhook = (f, name, pos, path, responseMode = "responseNode", extra = {}) =>
  f.add(name, "n8n-nodes-base.webhook", 2.1, pos, { httpMethod: "POST", path, responseMode, options: {} }, { webhookId: uuid(`${f.id}/${name}/hook`), ...extra });

/** A webhook only the tests use: unauthenticated, so it is a disabled node (never registered) outside --test. */
const testWebhook = (f, name, pos, path, responseMode = "responseNode") =>
  webhook(f, name, pos, path, responseMode, TEST ? {} : { disabled: true, notes: "Jen pro testy: zapíná ho npm run load:test." });

/**
 * A call to the personal-data filter service (server/shield/server.py, API v1): the address from the build's settings,
 * 3 s per try and two tries a second apart (like ARES), the full response and never an error, so the Code node after
 * it sees every outcome, the error item of a failed connection included, and fails closed.
 */
const shieldCall = (f, name, pos, path, field) =>
  f.add(name, "n8n-nodes-base.httpRequest", 4.2, pos, {
    method: "POST",
    url: `${CONFIG.shieldUrl}${path}`,
    sendBody: true,
    specifyBody: "json",
    jsonBody: `={{ JSON.stringify($json.${field}) }}`,
    options: { response: { response: { fullResponse: true, neverError: true } }, timeout: 3000 },
  }, { retryOnFail: true, maxTries: 2, waitBetweenTries: 1000, onError: "continueRegularOutput" });

const respond = (f, name, pos, body, options = {}) =>
  f.add(name, "n8n-nodes-base.respondToWebhook", 1.4, pos, { respondWith: "json", responseBody: body, options });

const tableInsert = (f, name, pos, table) =>
  f.add(name, "n8n-nodes-base.dataTable", 1.1, pos, {
    resource: "row",
    operation: "insert",
    dataTableId: { __rl: true, mode: "name", value: table },
    columns: { mappingMode: "autoMapInputData", value: null },
    options: {},
  });

const tableRead = (f, name, pos, table) =>
  f.add(name, "n8n-nodes-base.dataTable", 1.1, pos, {
    resource: "row",
    operation: "get",
    dataTableId: { __rl: true, mode: "name", value: table },
    returnAll: true,
  }, { executeOnce: true, alwaysOutputData: true });

/** Columns are names (string columns) or { name, type } (boolean, date, number, string). */
const tableCreate = (f, name, pos, table, columns) =>
  f.add(name, "n8n-nodes-base.dataTable", 1.1, pos, {
    resource: "table",
    operation: "create",
    tableName: table,
    columns: { column: columns.map((c) => (typeof c === "string" ? { name: c, type: "string" } : c)) },
    options: { createIfNotExists: true },
  }, { executeOnce: true });

const toItems = (f, name, pos, expression) =>
  f.add(name, "n8n-nodes-base.code", 2, pos, { mode: "runOnceForAllItems", jsCode: `// Each object in the list becomes one item (one table row).\nreturn [].concat(${expression}).map((json) => ({ json }));` });

const gmail = (f, name, pos, to, subject, html) =>
  f.add(name, "n8n-nodes-base.gmail", 2.1, pos, {
    sendTo: to,
    subject,
    emailType: "html",
    message: html,
    options: { appendAttribution: false },
  });

const sheetsAppend = (f, name, pos, rowExpr) =>
  f.add(name, "n8n-nodes-base.googleSheets", 4.7, pos, {
    operation: "append",
    documentId: { __rl: true, mode: "url", value: "={{ $('Nastavení').first().json.config.sheetUrl }}" },
    sheetName: { __rl: true, mode: "name", value: "Poptávky" },
    columns: { mappingMode: "autoMapInputData", value: {} },
    options: { cellFormat: "RAW" },
  });

// The copy of each stored lead in Google Sheets (src/logic/sheets.js). Every node signs in with the service account
// and reads its file's ID from the same setting as its gate (scripts/google-gate.js; npm run validate checks it). All
// of them use the file's first tab (gid 0, the one a new file starts with).
const SHEET_KEY = { private: "sheetsPrivateId", public: "sheetsPublicId" };
const sheetsNode = (f, name, pos, source, sheet, parameters, extra = {}) =>
  f.add(name, "n8n-nodes-base.googleSheets", 4.7, pos, {
    authentication: "serviceAccount",
    resource: "sheet",
    ...parameters,
    documentId: { __rl: true, mode: "id", value: documentIdExpression(source, SHEET_KEY[sheet]) },
    sheetName: { __rl: true, mode: "id", value: "0" },
  }, { credentials: { googleApi: GOOGLE_CREDENTIAL }, ...extra });
const sheetsGate = (f, name, pos, source, sheet) => ifTrue(f, name, pos, gateExpression(source, SHEET_KEY[sheet]));
// Append through the API's append call (useAppend), so two leads stored at once cannot write the same row. RAW keeps
// every value as typed text: nothing a lead holds turns into a formula.
const sheetsCopy = (f, name, pos, source, sheet) =>
  sheetsNode(f, name, pos, source, sheet, {
    operation: "append",
    columns: { mappingMode: "autoMapInputData", value: {} },
    options: { cellFormat: "RAW", useAppend: true },
  }, { onError: "continueErrorOutput" });
// Unformatted values, dates as serial numbers: the clean-up reads a typed date the same way whatever its format.
const sheetsRead = (f, name, pos, source, sheet) =>
  sheetsNode(f, name, pos, source, sheet, {
    operation: "read",
    options: { outputFormatting: { values: { general: "UNFORMATTED_VALUE", date: "SERIAL_NUMBER" } } },
  }, { executeOnce: true, alwaysOutputData: true });
const sheetsDelete = (f, name, pos, source, sheet) =>
  sheetsNode(f, name, pos, source, sheet, {
    operation: "delete",
    toDelete: "rows",
    startIndex: "={{ $json.start }}",
    numberToDelete: "={{ $json.count }}",
  });

// The lead row's columns (plain keys, see src/logic/emails.js) and the outbox's.
const LEAD_COLUMNS = ["prijato", "jmeno", "email", "ico", "firma", "sidlo", "ares", "kategorie", "priorita", "shrnuti", "trideni", "stav"];
const OUTBOX_COLUMNS = ["prijato", "druh", "komu", "predmet", "text"];
const AI_COLUMNS = ["den"];
// The receipt row (src/logic/receipt.js): typed, so the seal gets numbers and booleans back. createIfNotExists never
// retypes an existing table: a uctenky made by an older build keeps its columns (the e2e test catches that).
const RECEIPT_COLUMNS = [
  { name: "v", type: "number" }, { name: "path", type: "string" }, { name: "reason", type: "string" },
  { name: "model", type: "string" }, { name: "fallback", type: "boolean" }, { name: "category", type: "string" },
  { name: "priority", type: "string" }, { name: "checks", type: "string" }, { name: "ares_found", type: "boolean" },
  { name: "prompt", type: "string" }, { name: "workflow", type: "string" },
];

/**
 * The public demo's form: no name or e-mail; what a visitor types goes only to the AI, the 7-day store and, when their
 * IDs are set, the Google Sheets copies (without the message text or summary). The privacy notice (/soukromi) and the
 * landing page (/) are static pages that nginx serves (server/www).
 */
function publicForm() {
  return {
    formTitle: "Poptávka (ukázka automatizace)",
    // The data notice sits in <strong>, which src/nodes/form.css draws as a card: the sanitiser drops class attributes.
    formDescription: [
      "Ukázka automatizace v n8n: zkuste napsat poptávku, reklamaci nebo dotaz jako zákazník fiktivní firmy Demo s.r.o. Automatizace zprávu zkontroluje, IČO dohledá v registru ARES, roztřídí ji pomocí AI (Claude od Anthropic) a hned ukáže výsledek.",
      "<i>An n8n automation demo: write an inquiry, a complaint or a question in Czech or English and see how it gets sorted.</i>",
    ].join("\n\n") +
      "<strong>Nepište prosím jména, e-maily, telefony ani jiné osobní údaje. Text se uloží na 7 dní. <a href=\"/soukromi\">Jak se zpracovávají údaje</a>\n<i>Please use no personal data. The text is stored for 7 days.</i></strong>",
    formFields: {
      values: [
        { fieldLabel: "Zpráva", fieldType: "textarea", placeholder: "Dobrý den, poptáváme 200 sklenic s logem do konce měsíce. Jaká by byla cena?", requiredField: true },
        { fieldLabel: "IČO", placeholder: "8 číslic, nepovinné (např. 27082440)" },
        { fieldLabel: "Souhlas", fieldType: "checkbox", fieldOptions: { values: [{ option: "Souhlasím se zpracováním textu podle informací o zpracování údajů" }] }, requiredField: true },
      ],
    },
    responseMode: "onReceived",
    options: {
      path: "poptavka",
      appendAttribution: false,
      buttonLabel: "Odeslat a roztřídit",
      customCss: readFileSync(join(ROOT, "src", "nodes", "form.css"), "utf8"),
    },
  };
}

// =================================================================================================================
// 1. Lead intake
// =================================================================================================================
/**
 * Where each intake node sits (its top left corner, on the editor's 16 px grid). The stages read left to right:
 * intake and checks, the daily AI cap above the AI lane, the AI lane (filter, Claude and its retry loop), the junction
 * (Dokonči, Kam dál?), store and receipt, then the e-mails and the copies, with the unused google output on the bottom
 * row. Every IF with an exit to Dokonči or Kam dál? sits lower than the nodes between it and its target, so that wire
 * runs on a free lane under them: Platná? (the rules path for a message with errors) lowest, then AI zapnuto?, the
 * cap's two IFs, Skryto? and Claude odpověděl?. A column is 240 px: a node and room for a two-line name beside the next.
 * The positions are behaviour too. In n8n's v1 order the children of one node run topmost first, so the e-mails run
 * before the Sheets copies and those before Salesforce (build.test.js checks it). npm run validate checks that no node,
 * name or note overlaps another, that no wire runs through a node or over a note's text, and that each node sits in its
 * own stage's frame (scripts/check-layout.js, INTAKE_STAGES).
 */
function intakeLayout() {
  const C = (i) => i * 240;
  // The rows, top to bottom: the cap's nodes, the AI lane, the retry wait, the filter's exit, the cap's IFs, the
  // checks' bus to Dokonči, and the rules path from Platná?, whose row the store and receipt continue.
  const ROW = { cap: -192, lane: 0, wait: 176, gate: 288, capGate: 448, bus: 608, reject: 768 };
  const pos = {};
  const put = (name, x, y) => {
    pos[name] = [x, y];
  };
  put("Formulář", C(0), ROW.reject - 96);
  put("Test (JSON)", C(0), ROW.reject + 96);
  put("Nastavení", C(1), ROW.reject);
  put("Připrav poptávku", C(2), ROW.reject);
  put("Platná?", C(3), ROW.reject);
  put("Má IČO?", C(4), ROW.bus);
  put("ARES", C(5), ROW.bus - 160);
  put("Výsledek ARES", C(6), ROW.bus);
  put("AI zapnuto?", C(7), ROW.bus);
  put("Hlídat limit AI?", C(8), ROW.capGate);
  put("Den pro limit", C(9), ROW.cap);
  put("Zapiš volání AI", C(10), ROW.cap);
  put("Volání AI dnes", C(11), ROW.cap);
  put("Limit AI", C(12), ROW.cap);
  put("Pod limitem?", C(13), ROW.capGate);
  put("Připrav AI", C(14), ROW.lane);
  if (SHIELD) {
    put("Skryj osobní údaje", C(15), ROW.lane);
    put("Výsledek skrytí", C(16), ROW.lane);
    put("Skryto?", C(17), ROW.gate);
  }
  // The retry loop: Počkej sits left of Claude and under it, so the loop's wires stay inside the AI frame and cross
  // only each other (the editor draws a wire back to the left as a step below its source).
  const claude = SHIELD ? C(19) + 64 : C(15);
  put("Claude", claude, ROW.lane);
  put("Vyhodnoť AI", claude + 240, ROW.lane);
  put("Znovu?", claude + 480, ROW.lane);
  put("Počkej", claude - 128, ROW.wait);
  let junction = claude + 720;
  if (SHIELD) {
    // 16 px above Počkej, Znovu?'s other child, so their v1 order stays as it was before this layout (scripts/compare-builds.js).
    put("Claude odpověděl?", junction, ROW.wait - 16);
    put("Vrať údaje", junction + 240, ROW.lane);
    put("Výsledek vrácení", junction + 480, ROW.lane);
    junction += 720;
  }
  // Dokonči's input lines up with AI zapnuto?'s false output, Kam dál?'s with Platná?'s, and Kam dál?'s third output
  // (local) with the store row.
  put("Dokonči", junction, ROW.bus + 16);
  const route = junction + 240;
  put("Kam dál?", route, ROW.reject - 16);
  const store = ROW.reject + 32;
  put("Výsledek testu", route + 240, store - 384);
  put("Zahodit", route + 240, store - 208);
  const S = route + 480;
  put("Řádek", S, store);
  put("Ulož poptávku", S + 240, store);
  put("Účtenka", S + 480, store);
  put("Zapiš účtenku", S + 720, store);
  // The e-mails and the copies after one free column, so the fan-out from Zapiš účtenku stays clear of their notes.
  // Top to bottom (the order they run in): e-mails, private sheet, public sheet, Salesforce.
  const M = S + 1200;
  put("Poslat e-maily? (local)", M, store);
  const mail = PUBLIC ? store + 192 : store;
  put("E-maily", M + 240, mail);
  put("Ulož odchozí poštu", M + 480, mail);
  if (PUBLIC) {
    // Above the store row, so the wire from Zahodit runs straight over the store's frame. The e-mails' frame holds
    // these two as well (INTAKE_STAGES), so its text sits above them and the climb from Poslat e-maily? stays under it.
    put("Text pro návštěvníka", M + 720, store - 208);
    put("Výsledek pro návštěvníka", M + 960, store - 208);
  }
  // A copy row: gate, row, copy, and the alert one step lower, in line with the copy's error output.
  const copyRow = (y, [gate, row, copy, alert]) => {
    put(gate, M, y);
    put(row, M + 240, y);
    put(copy, M + 480, y);
    put(alert, M + 720, y + 16);
  };
  const privateRow = mail + 352;
  const publicRow = privateRow + 256;
  copyRow(privateRow, ["Soukromý list?", "Řádek (soukromý list)", "Kopie do soukromého listu", "Upozornění (soukromý list)"]);
  copyRow(publicRow, ["Veřejný list?", "Řádek (veřejný list)", "Kopie do veřejného listu", "Upozornění (veřejný list)"]);
  put("Ulož upozornění (Sheets)", M + 960, privateRow + 144);
  // Each further stage one frame lower: Salesforce (local build only), then the filter's alert, which so runs last.
  let next = publicRow + 464;
  if (!PUBLIC) {
    copyRow(next, ["Salesforce?", "Lead pro Salesforce", "Vytvoř lead v Salesforce", "Upozornění (Salesforce)"]);
    put("Ulož upozornění (Salesforce)", M + 960, next + 16);
    next += 464;
  }
  // The filter's alert starts half a column right of the others and, in a build with the filter, the google output a
  // column right: the wires to their first nodes drop far and would cross their frames' text otherwise, and further
  // right the alert's wire runs through Salesforce? (scripts/check-layout.js; M + 112 to M + 144 pass).
  if (SHIELD) {
    put("Filtr selhal?", M + 128, next);
    put("Upozornění (filtr)", M + 368, next);
    put("Ulož upozornění (filtr)", M + 608, next);
    next += 464;
  }
  const googleX = SHIELD ? S + 240 : S;
  GOOGLE_OUTPUT.forEach((name, i) => put(name, googleX + i * 240, next - 32));
  return pos;
}

// The google output's nodes, in order. Three of them need the owner's Google Sheets or Gmail account.
const GOOGLE_OUTPUT = ["Řádek (Sheets)", "Zapiš do Google Sheets", "Účtenka (Sheets)", "Zapiš účtenku (Sheets)", "Poslat e-maily? (google)", "Souhrn týmu", "Potvrdit zákazníkovi?", "Potvrzení zákazníkovi"];

/**
 * The intake's stages: each frame's name and the nodes it holds (intakeNotes() sizes the frame around those of them a
 * variant has). Every intake node is listed once; npm run validate and test/unit/layout.test.js check that each node
 * sits inside its own stage's frame and no other (scripts/check-layout.js), so a new node needs a stage here.
 */
export const INTAKE_STAGES = {
  "Popis (příjem)": ["Formulář", "Test (JSON)", "Nastavení", "Připrav poptávku", "Platná?", "Má IČO?", "ARES", "Výsledek ARES", "AI zapnuto?"],
  "Popis (limit AI)": ["Hlídat limit AI?", "Den pro limit", "Zapiš volání AI", "Volání AI dnes", "Limit AI", "Pod limitem?"],
  "Popis (AI)": ["Připrav AI", "Skryj osobní údaje", "Výsledek skrytí", "Skryto?", "Claude", "Vyhodnoť AI", "Znovu?", "Počkej", "Claude odpověděl?", "Vrať údaje", "Výsledek vrácení"],
  "Popis (rozcestí)": ["Dokonči", "Kam dál?", "Výsledek testu", "Zahodit"],
  "Popis (uložení)": ["Řádek", "Ulož poptávku", "Účtenka", "Zapiš účtenku"],
  // The public build's result page shares the e-mails' frame: the false wire of "Poslat e-maily? (local)" climbs to it,
  // and inside one frame that climb stays under the frame's text.
  "Popis (e-maily)": ["Poslat e-maily? (local)", "E-maily", "Ulož odchozí poštu", "Text pro návštěvníka", "Výsledek pro návštěvníka"],
  "Popis (Sheets)": ["Soukromý list?", "Řádek (soukromý list)", "Kopie do soukromého listu", "Upozornění (soukromý list)", "Veřejný list?", "Řádek (veřejný list)", "Kopie do veřejného listu", "Upozornění (veřejný list)", "Ulož upozornění (Sheets)"],
  "Popis (Salesforce)": ["Salesforce?", "Lead pro Salesforce", "Vytvoř lead v Salesforce", "Upozornění (Salesforce)", "Ulož upozornění (Salesforce)"],
  "Popis (filtr selhal)": ["Filtr selhal?", "Upozornění (filtr)", "Ulož upozornění (filtr)"],
  "Popis (výstup google)": GOOGLE_OUTPUT,
};

/**
 * The intake's sticky notes: one grey frame behind each stage of INTAKE_STAGES (sized from its nodes and names), the
 * read-me and the filter's note in blue above their stages, and the google output's frame in gold, since it needs the
 * owner's accounts. Each note's name starts with "Popis" or names its topic: n8n tells nodes and notes apart by name only.
 */
function intakeNotes(f) {
  const byName = new Map(f.nodes.map((n) => [n.name, n]));
  // header: room for the title and the text above the stage's first row.
  const frame = (name, content, { color = 7, header = 96 } = {}) => {
    const boxes = INTAKE_STAGES[name].filter((m) => byName.has(m)).map((m) => footprint(byName.get(m), f));
    const pad = 16;
    const x1 = Math.min(...boxes.map((b) => b.x1)) - pad;
    const y1 = Math.min(...boxes.map((b) => b.y1)) - pad - header;
    const x2 = Math.max(...boxes.map((b) => b.x2)) + pad;
    const y2 = Math.max(...boxes.map((b) => b.y2)) + pad;
    f.note(name, [x1, y1], content, x2 - x1, y2 - y1, color);
    return { x1, y1 };
  };
  const intakeFrame = frame("Popis (příjem)", [
    "## Příjem a kontrola",
    "Formulář nebo testovací webhook, kontrola údajů a IČO v registru ARES. Zpráva s chybou jde po spodní lince přímo do uzlu Kam dál? a nic se neuloží.",
  ].join("\n"));
  frame("Popis (limit AI)", [
    "## Denní limit AI",
    "Jen u živého formuláře s `aiDailyCap` větším než 0: zapíše volání do `ai_volani` a spočítá dnešní volání. Nad limitem třídí pravidla.",
  ].join("\n"));
  // The restored kinds follow POLICY in server/shield/server.py: the rest (accounts, secrets, health) keep their markers.
  const aiFrame = frame("Popis (AI)", [
    "## Třídění přes Claude",
    SHIELD
      ? "Filtr nahradí osobní údaje značkami, Claude zprávu roztřídí (při chybě API počká a zkusí to znovu) a jména, kontakty, adresy a čísla objednávek se vrátí do shrnutí. Když selže filtr nebo Claude, roztřídí zprávu pravidla po spodní lince."
      : "Claude zprávu roztřídí; při chybě API počká a zkusí to znovu. Když Claude neodpoví, roztřídí zprávu pravidla po spodní lince.",
  ].join("\n"), { header: 112 });
  frame("Popis (rozcestí)", [
    "## Rozcestí",
    "Dokonči třídí pravidly, když AI neběžela nebo selhala, a přidá údaje z ARES. Kam dál? vrátí výsledek testu, zahodí zprávu s chybou, nebo poptávku uloží (výstup `local` či `google`).",
  ].join("\n"));
  frame("Popis (uložení)", [
    "## Uložení a účtenka",
    "Poptávka do tabulky `poptavky`, účtenka rozhodnutí do `uctenky` (bez textu zprávy, IČO, názvu firmy a IP adresy).",
  ].join("\n"));
  frame("Popis (e-maily)", (PUBLIC ? [
    "## E-maily a výsledek",
    "Ve výstupu `local` se nic neodesílá: souhrn pro tým se uloží do tabulky `odchozi_posta`. Formulář ukázky e-mail nežádá, potvrzení zákazníkovi proto není. Potom se zobrazí stránka s výsledkem třídění; běh na ni čeká nejvýše 10 minut.",
  ] : [
    "## E-maily",
    "Ve výstupu `local` se nic neodesílá: souhrn pro tým a potvrzení zákazníkovi se uloží do tabulky `odchozi_posta`. Spam e-maily nemá.",
  ]).join("\n"));
  frame("Popis (Sheets)", [
    "## Kopie do Google Sheets",
    "Po uložení poptávky a účtenky: soukromý list (řádek poptávky a číslo účtenky; ve veřejné ukázce bez shrnutí a bez IČO podnikající fyzické osoby) a veřejný přehled (hodina, kategorie, priorita, Claude nebo pravidla, číslo účtenky). Prázdné ID v nastavení (`sheetsPrivateId`, `sheetsPublicId`) znamená, že se větev nespustí. Chyba Google nezmění nic z toho, co je uložené ani co viděl návštěvník: zapíše jen upozornění do `odchozi_posta`.",
  ].join("\n\n"), { header: 144 });
  if (!PUBLIC) {
    frame("Popis (Salesforce)", [
      "## Lead v Salesforce",
      "Po uložení poptávky, účtenky, e-mailů a kopií do Google Sheets: jeden lead v organizaci Salesforce (Last Name „Poptávka č. <účtenka> (<datum UTC>)“, firma z ARES, zdroj Web, hodnocení podle priority, spam rovnou uzavřený). Bez jména, e-mailu a textu zprávy; IČO a sídlo jen u firmy nalezené v ARES. `salesforceEnabled` v nastavení zapíná větev; jen místní build, veřejná ukázka ji nemá. Chyba Salesforce nezmění nic z uloženého: zapíše jen upozornění do `odchozi_posta`.",
    ].join("\n\n"), { header: 160 });
  }
  if (SHIELD) {
    frame("Popis (filtr selhal)", [
      "## Upozornění na filtr",
      "Když filtr osobních údajů selhal (účtenka s důvodem `filter_down`) a poptávku roztřídila pravidla, zapíše upozornění do `odchozi_posta`: číslo účtenky, čas a kód chyby, žádný údaj z poptávky. Ranní přehled je sečte.",
    ].join("\n"), { header: 112 });
  }
  // The red marks on these three nodes are expected: n8n flags a Google node with no account chosen. No credential is
  // attached here on purpose; the owner picks their own accounts only if they switch the output to google.
  frame("Popis (výstup google)", [
    "## Výstup google",
    "Tato větev běží jen při výstupu `google`. Uzly Zapiš do Google Sheets, Souhrn týmu a Potvrzení zákazníkovi mají červenou značku (a Publish hlásí 3 uzly s problémy), dokud v nich nevyberete účty Google Sheets a Gmail.",
  ].join("\n"), { color: 2 });
  // The read-me above the first stage, the filter's note above the AI stage.
  const readme = { width: 640, height: 352 };
  f.note("Popis", [intakeFrame.x1, intakeFrame.y1 - 32 - readme.height], [
    "## Příjem poptávky",
    "Formulář (nebo testovací webhook) → kontrola údajů a IČO → ARES → " + (SHIELD ? "filtr osobních údajů → " : "") + "třídění přes Claude (s pravidly jako zálohou) → uložení → účtenka rozhodnutí (tabulka `uctenky`, bez textu zprávy, IČO, názvu firmy a IP adresy; každou noc ji zapečetí workflow 5) → souhrn týmu a potvrzení zákazníkovi → kopie do Google Sheets, jen když je v nastavení ID souboru" + (PUBLIC ? "" : " → lead v Salesforce, když je zapnutý `salesforceEnabled`") + ".",
    "Nastavení: uzel **Nastavení** (firma, e-mail týmu, výstup `local` / `google`, AI zapnuto, model, ID souborů Google Sheets). Stejné hodnoty musí mít i workflow 2 a 3; nejjistější je změnit `DEFAULTS` ve `scripts/build.js` a spustit `npm run build` a `npm run load` (load přepíše úpravy z editoru).",
    "Kód v uzlech Code generuje `npm run build` ze složky `src/`; upravujte tam.",
  ].join("\n\n"), readme.width, readme.height, 5);
  if (SHIELD) {
    const filter = { width: 800, height: 416 };
    f.note("Filtr osobních údajů", [aiFrame.x1, aiFrame.y1 - 32 - filter.height], [
      "## Filtr osobních údajů",
      `Před tříděním pošle uzel **Skryj osobní údaje** text zprávy místní službě filtru (\`server/shield/\`, spouští ji \`npm run shield\` nebo \`npm start\`, adresa ${CONFIG.shieldUrl}). Filtr nahradí osobní údaje, které ve zprávě najde (jména, e-maily, telefony, čísla účtů, adresy a další), zástupnými značkami jako [jméno A]. Claude dostane jen takto upravený text a údaje o firmě z ARES. Opakovaný pokus posílá přesně tentýž požadavek.`,
      "Když filtr neodpoví nebo odpoví jinak, než má (jiný tvar, jiná verze filtru, údaj stále v textu), k Claude se neodešle nic a zprávu roztřídí pravidla s upozorněním `ai_fallback: filter_down: …`.",
      "Po odpovědi Claude vrátí uzel **Vrať údaje** do shrnutí jména, e-maily, telefony, adresy, místa a čísla objednávek. Ostatní údaje (například čísla účtů, hesla nebo údaje o zdraví) zůstanou ve shrnutí jako značky. Návrh odpovědi údaje nikdy nedostane: každá značka v něm se nahradí slovem (vynecháno). Kód filtru je kopie z ukázky pojišťovny (`server/shield/vendor/`), needitujte ho ručně.",
    ].join("\n\n"), filter.width, filter.height, 5);
  }
}

function intake() {
  const f = new Flow("LeadIntake000001", "Poptávky 1: příjem a třídění");
  const layout = intakeLayout();
  const P = (name) => {
    if (!layout[name]) throw new Error(`intakeLayout() has no position for "${name}"`);
    return layout[name];
  };

  f.add("Formulář", "n8n-nodes-base.formTrigger", 2.3, P("Formulář"), PUBLIC ? publicForm() : {
    formTitle: "Poptávka",
    formDescription: "Napište nám, co potřebujete. Odpovíme do dvou pracovních dnů. Údaje z formuláře použijeme jen k vyřízení dotazu. Text zprávy (bez jména a e-mailu) předáváme k roztřídění službě Claude od společnosti Anthropic (USA), proto do něj neuvádějte citlivé údaje." +
      (SHIELD ? " Osobní údaje, které v textu najdeme, před odesláním k AI nahradíme zástupnými značkami." : ""),
    formFields: {
      values: [
        { fieldLabel: "Jméno a příjmení", placeholder: "Jana Nováková" },
        { fieldLabel: "E-mail", fieldType: "email", placeholder: "jana@firma.cz", requiredField: true },
        { fieldLabel: "IČO", placeholder: "8 číslic (nepovinné)" },
        { fieldLabel: "Zpráva", fieldType: "textarea", requiredField: true },
        { fieldLabel: "Souhlas", fieldType: "checkbox", fieldOptions: { values: [{ option: "Souhlasím se zpracováním údajů pro vyřízení dotazu" }] }, requiredField: true },
      ],
    },
    responseMode: "onReceived",
    options: { path: "poptavka", respondWithOptions: { values: { formSubmittedText: "Děkujeme, zprávu jsme přijali. Potvrzení vám přijde e-mailem." } } },
  }, { webhookId: uuid(`${f.id}/form/hook`) });
  // A Form Trigger rules out Respond to Webhook in the same workflow, so the test webhook answers with the output of
  // the last node that ran ("Výsledek testu").
  testWebhook(f, "Test (JSON)", P("Test (JSON)"), "lead-test", "lastNode");
  settingsNode(f, P("Nastavení"));
  code(f, "Připrav poptávku", P("Připrav poptávku"), "prepare.js");
  ifTrue(f, "Platná?", P("Platná?"), "={{ $json.rejected === false }}");
  ifTrue(f, "Má IČO?", P("Má IČO?"), "={{ $json.aresNeeded }}");
  f.add("ARES", "n8n-nodes-base.httpRequest", 4.2, P("ARES"), {
    url: "=https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{{ $json.lead.ico }}",
    options: { response: { response: { fullResponse: true, neverError: true } }, timeout: 10000 },
  }, { retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" });
  code(f, "Výsledek ARES", P("Výsledek ARES"), "ares-result.js");
  ifTrue(f, "AI zapnuto?", P("AI zapnuto?"), "={{ $json.useAi }}");
  // The daily AI cap (config.aiDailyCap > 0, live form only): add this run's row to ai_volani first, then read back
  // up to cap + 1 of today's rows. Runs that arrive together each see the others' rows, so a burst cannot slip past
  // the cap (a counter in workflow static data could: n8n saves it only when a run ends or waits).
  ifTrue(f, "Hlídat limit AI?", P("Hlídat limit AI?"), "={{ Number($json.config.aiDailyCap) > 0 && $json.mode === 'live' }}");
  toItems(f, "Den pro limit", P("Den pro limit"), '{ den: new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" }) }');
  tableInsert(f, "Zapiš volání AI", P("Zapiš volání AI"), TABLE_AI);
  f.add("Volání AI dnes", "n8n-nodes-base.dataTable", 1.1, P("Volání AI dnes"), {
    resource: "row",
    operation: "get",
    dataTableId: { __rl: true, mode: "name", value: TABLE_AI },
    matchType: "allConditions",
    filters: { conditions: [{ keyName: "den", condition: "eq", keyValue: "={{ $('Den pro limit').first().json.den }}" }] },
    returnAll: false,
    limit: "={{ Number($('Výsledek ARES').first().json.config.aiDailyCap) + 1 }}",
  }, { executeOnce: true, alwaysOutputData: true });
  code(f, "Limit AI", P("Limit AI"), "ai-cap.js");
  ifTrue(f, "Pod limitem?", P("Pod limitem?"), "={{ $json.useAi }}");
  // The personal-data filter (DESIGN-SHIELD.md 4.1, SHIELD builds only): "Připrav AI" builds the hide request, the
  // filter answers through "Skryj osobní údaje", and only "Skryto?" (true) leads to "Claude"; after Claude's answer
  // "Vrať údaje" brings the allowed details back into the summary. The shared Code nodes get NODE = { shield }, so a
  // build without the filter never names its nodes (n8n fails a run on a reference to a node that does not exist).
  const NODE_ARGS = { shield: SHIELD };
  code(f, "Připrav AI", P("Připrav AI"), "ai-prepare.js", NODE_ARGS);
  if (SHIELD) {
    shieldCall(f, "Skryj osobní údaje", P("Skryj osobní údaje"), "/v1/hide", "hideRequest");
    code(f, "Výsledek skrytí", P("Výsledek skrytí"), "shield-hidden.js", NODE_ARGS);
    ifTrue(f, "Skryto?", P("Skryto?"), "={{ $json.ok }}");
  }
  // --claude-stub: the local stub test/e2e.js runs, with no credential, so no API key leaves n8n.
  const claudeTarget = CLAUDE_STUB
    ? { url: `http://127.0.0.1:${CLAUDE_STUB_PORT}/v1/messages`, authentication: "none" }
    : { url: "https://api.anthropic.com/v1/messages", authentication: "predefinedCredentialType", nodeCredentialType: "anthropicApi" };
  f.add("Claude", "n8n-nodes-base.httpRequest", 4.2, P("Claude"), {
    method: "POST",
    ...claudeTarget,
    sendHeaders: true,
    specifyHeaders: "json",
    jsonHeaders: "={{ JSON.stringify($json.anthropicHeaders) }}",
    sendBody: true,
    specifyBody: "json",
    jsonBody: "={{ JSON.stringify($json.anthropicRequest) }}",
    options: { response: { response: { fullResponse: true, neverError: true } }, timeout: 120000 },
  }, { ...(CLAUDE_STUB ? {} : { credentials: { anthropicApi: ANTHROPIC_CREDENTIAL } }), onError: "continueRegularOutput" });
  code(f, "Vyhodnoť AI", P("Vyhodnoť AI"), "ai-evaluate.js", NODE_ARGS);
  ifTrue(f, "Znovu?", P("Znovu?"), "={{ $json.retry }}");
  f.add("Počkej", "n8n-nodes-base.wait", 1.1, P("Počkej"), {
    amount: "={{ Math.max(1, $json.waitSeconds) }}",
    unit: "seconds",
  }, { webhookId: uuid(`${f.id}/wait/hook`) });
  if (SHIELD) {
    ifTrue(f, "Claude odpověděl?", P("Claude odpověděl?"), "={{ $json.aiResult.ok }}");
    shieldCall(f, "Vrať údaje", P("Vrať údaje"), "/v1/restore", "restoreRequest");
    code(f, "Výsledek vrácení", P("Výsledek vrácení"), "shield-restored.js", NODE_ARGS);
  }
  code(f, "Dokonči", P("Dokonči"), "finish.js", NODE_ARGS);
  switchOn(f, "Kam dál?", P("Kam dál?"), "={{ $json.route }}", ["test", "rejected", "local", "google"]);
  code(f, "Výsledek testu", P("Výsledek testu"), "test-result.js");
  f.add("Zahodit", "n8n-nodes-base.noOp", 1, P("Zahodit"), {});
  // local: Data Tables. Every stored lead (spam too) gets a decision receipt right after it is stored; the insert
  // returns the row with the number (id) and the UTC time (createdAt) n8n gave it. If the receipt cannot be written,
  // the run fails like a failed lead store and the error workflow reports it.
  toItems(f, "Řádek", P("Řádek"), "$json.row");
  tableInsert(f, "Ulož poptávku", P("Ulož poptávku"), TABLE_LEADS);
  code(f, "Účtenka", P("Účtenka"), "receipt.js");
  tableInsert(f, "Zapiš účtenku", P("Zapiš účtenku"), TABLE_RECEIPTS);
  ifTrue(f, "Poslat e-maily? (local)", P("Poslat e-maily? (local)"), "={{ $('Dokonči').first().json.outbox.length > 0 }}");
  toItems(f, "E-maily", P("E-maily"), "$('Dokonči').first().json.outbox");
  tableInsert(f, "Ulož odchozí poštu", P("Ulož odchozí poštu"), TABLE_OUTBOX);
  // The Google Sheets copies (local route only: output google writes every lead to its own sheet already). They hang
  // below the e-mails, so n8n runs them last (v1 order: the topmost branch first), and in the public build after the
  // visitor's result page. With an empty ID the gate stops the branch before any Google node. A Google error goes to
  // the copy's error output: an alert row in odchozi_posta, and the run stays successful.
  const sheetsBranch = (sheet, gate, row, copy, alert) => {
    sheetsGate(f, gate, P(gate), "$('Dokonči').first().json", sheet);
    code(f, row, P(row), "sheets-row.js", { sheet });
    sheetsCopy(f, copy, P(copy), "$('Dokonči').first().json", sheet);
    code(f, alert, P(alert), "sheets-error.js", { sheet });
    f.link("Zapiš účtenku", gate);
    f.link(gate, row, 0);
    f.link(row, copy);
    f.link(copy, alert, 1);
    f.link(alert, "Ulož upozornění (Sheets)");
  };
  tableInsert(f, "Ulož upozornění (Sheets)", P("Ulož upozornění (Sheets)"), TABLE_OUTBOX);
  // The Salesforce record (src/logic/salesforce.js; local build only, never in the public one): one Lead per stored
  // lead, below the Sheets copies, so n8n runs it last. Gate, the Lead, the create; a Salesforce error goes to the
  // node's error output, an alert row in odchozi_posta, and the run stays successful. No retry: a create repeated after
  // a timeout could make a second Lead (scripts/salesforce-gate.js; npm run validate checks all of it).
  if (!PUBLIC) {
    ifTrue(f, "Salesforce?", P("Salesforce?"), salesforceGateExpression("$('Dokonči').first().json"));
    code(f, "Lead pro Salesforce", P("Lead pro Salesforce"), "salesforce-lead.js");
    f.add("Vytvoř lead v Salesforce", "n8n-nodes-base.salesforce", 1.1, P("Vytvoř lead v Salesforce"), {
      authentication: "oAuth2",
      resource: "lead",
      operation: "create",
      company: "={{ $json.Company }}",
      lastname: "={{ $json.LastName }}",
      additionalFields: {
        leadSource: "={{ $json.LeadSource }}",
        status: "={{ $json.Status }}",
        rating: "={{ $json.Rating }}",
        street: "={{ $json.Street }}",
        city: "={{ $json.City }}",
        postalCode: "={{ $json.PostalCode }}",
        description: "={{ $json.Description }}",
        ...(SALESFORCE_FAIL ? { customFieldsUi: { customFieldsValues: [{ fieldId: SALESFORCE_FAIL_FIELD, value: "test" }] } } : {}),
      },
    }, { credentials: { salesforceOAuth2Api: SALESFORCE_CREDENTIAL }, onError: "continueErrorOutput" });
    code(f, "Upozornění (Salesforce)", P("Upozornění (Salesforce)"), "salesforce-error.js");
    tableInsert(f, "Ulož upozornění (Salesforce)", P("Ulož upozornění (Salesforce)"), TABLE_OUTBOX);
  }
  // The filter's alert (src/logic/shield.js shieldAlert): when the filter failed and the rules sorted the stored lead,
  // one alert row in odchozi_posta, below every other branch of the receipt, so n8n runs it last. The 07:30 report
  // counts the same receipts. Local route only, like the Sheets and Salesforce alerts; the google route's team e-mail
  // carries the flag.
  if (SHIELD) {
    ifTrue(f, "Filtr selhal?", P("Filtr selhal?"), "={{ $json.reason === 'filter_down' }}");
    code(f, "Upozornění (filtr)", P("Upozornění (filtr)"), "shield-alert.js");
    tableInsert(f, "Ulož upozornění (filtr)", P("Ulož upozornění (filtr)"), TABLE_OUTBOX);
  }
  // google: Sheets and Gmail. The receipts still go to the n8n Data Table.
  toItems(f, "Řádek (Sheets)", P("Řádek (Sheets)"), "$json.sheetRow");
  sheetsAppend(f, "Zapiš do Google Sheets", P("Zapiš do Google Sheets"));
  code(f, "Účtenka (Sheets)", P("Účtenka (Sheets)"), "receipt.js");
  tableInsert(f, "Zapiš účtenku (Sheets)", P("Zapiš účtenku (Sheets)"), TABLE_RECEIPTS);
  ifTrue(f, "Poslat e-maily? (google)", P("Poslat e-maily? (google)"), "={{ $('Dokonči').first().json.outbox.length > 0 }}");
  // The team first: if Gmail refuses the customer's address, the team already has the lead and the error alert fires.
  gmail(f, "Souhrn týmu", P("Souhrn týmu"), "={{ $('Dokonči').first().json.config.teamEmail }}", "={{ $('Dokonči').first().json.team.subject }}", "={{ $('Dokonči').first().json.team.html }}");
  // A lead with an address that is not a valid e-mail is kept for the team (flag email_invalid) with no confirmation.
  ifTrue(f, "Potvrdit zákazníkovi?", P("Potvrdit zákazníkovi?"), "={{ !!$('Dokonči').first().json.customer }}");
  gmail(f, "Potvrzení zákazníkovi", P("Potvrzení zákazníkovi"), "={{ $('Dokonči').first().json.customer.to }}", "={{ $('Dokonči').first().json.customer.subject }}", "={{ $('Dokonči').first().json.customer.html }}");
  if (PUBLIC) {
    // The public demo shows the visitor the result: one completion page for every way a run ends (stored, spam or
    // rejected). n8n then answers the form with a waiting page that polls /form-waiting/<execution id>.
    code(f, "Text pro návštěvníka", P("Text pro návštěvníka"), "visitor.js");
    // The run waits here until the visitor's browser opens the page. A bot that never does would leave it waiting,
    // with the message, for good (n8n prunes only finished runs), so it gives up after 10 minutes and finishes.
    f.add("Výsledek pro návštěvníka", "n8n-nodes-base.form", 2.5, P("Výsledek pro návštěvníka"), {
      operation: "completion",
      respondWith: "text",
      completionTitle: "={{ $json.title }}",
      completionMessage: "={{ $json.message }}",
      limitWaitTime: true,
      limitType: "afterTimeInterval",
      resumeAmount: 10,
      resumeUnit: "minutes",
      options: { customCss: readFileSync(join(ROOT, "src", "nodes", "visitor.css"), "utf8") },
    }, { webhookId: uuid(`${f.id}/completion/hook`) });
    f.link("Text pro návštěvníka", "Výsledek pro návštěvníka");
  }

  f.link("Formulář", "Nastavení");
  f.link("Test (JSON)", "Nastavení");
  f.link("Nastavení", "Připrav poptávku");
  f.link("Připrav poptávku", "Platná?");
  f.link("Platná?", "Má IČO?", 0);
  f.link("Platná?", "Kam dál?", 1);
  f.link("Má IČO?", "ARES", 0);
  f.link("Má IČO?", "Výsledek ARES", 1);
  f.link("ARES", "Výsledek ARES");
  f.link("Výsledek ARES", "AI zapnuto?");
  f.link("AI zapnuto?", "Hlídat limit AI?", 0);
  f.link("AI zapnuto?", "Dokonči", 1);
  f.link("Hlídat limit AI?", "Den pro limit", 0);
  f.link("Hlídat limit AI?", "Připrav AI", 1);
  f.link("Den pro limit", "Zapiš volání AI");
  f.link("Zapiš volání AI", "Volání AI dnes");
  f.link("Volání AI dnes", "Limit AI");
  f.link("Limit AI", "Pod limitem?");
  f.link("Pod limitem?", "Připrav AI", 0);
  f.link("Pod limitem?", "Dokonči", 1);
  if (SHIELD) {
    // Claude gets input only from "Skryto?" (true) and "Počkej" (scripts/shield-gate.js checks it).
    f.link("Připrav AI", "Skryj osobní údaje");
    f.link("Skryj osobní údaje", "Výsledek skrytí");
    f.link("Výsledek skrytí", "Skryto?");
    f.link("Skryto?", "Claude", 0);
    f.link("Skryto?", "Dokonči", 1);
  } else {
    f.link("Připrav AI", "Claude");
  }
  f.link("Claude", "Vyhodnoť AI");
  f.link("Vyhodnoť AI", "Znovu?");
  f.link("Znovu?", "Počkej", 0);
  if (SHIELD) {
    f.link("Znovu?", "Claude odpověděl?", 1);
    f.link("Claude odpověděl?", "Vrať údaje", 0);
    f.link("Claude odpověděl?", "Dokonči", 1);
    f.link("Vrať údaje", "Výsledek vrácení");
    f.link("Výsledek vrácení", "Dokonči");
  } else {
    f.link("Znovu?", "Dokonči", 1);
  }
  f.link("Počkej", "Claude");
  f.link("Dokonči", "Kam dál?");
  f.link("Kam dál?", "Výsledek testu", 0);
  f.link("Kam dál?", "Zahodit", 1);
  f.link("Kam dál?", "Řádek", 2);
  f.link("Kam dál?", "Řádek (Sheets)", 3);
  f.link("Řádek", "Ulož poptávku");
  f.link("Ulož poptávku", "Účtenka");
  f.link("Účtenka", "Zapiš účtenku");
  f.link("Zapiš účtenku", "Poslat e-maily? (local)");
  f.link("Poslat e-maily? (local)", "E-maily", 0);
  f.link("E-maily", "Ulož odchozí poštu");
  sheetsBranch("private", "Soukromý list?", "Řádek (soukromý list)", "Kopie do soukromého listu", "Upozornění (soukromý list)");
  sheetsBranch("public", "Veřejný list?", "Řádek (veřejný list)", "Kopie do veřejného listu", "Upozornění (veřejný list)");
  if (!PUBLIC) {
    f.link("Zapiš účtenku", "Salesforce?");
    f.link("Salesforce?", "Lead pro Salesforce", 0);
    f.link("Lead pro Salesforce", "Vytvoř lead v Salesforce");
    f.link("Vytvoř lead v Salesforce", "Upozornění (Salesforce)", 1);
    f.link("Upozornění (Salesforce)", "Ulož upozornění (Salesforce)");
  }
  if (SHIELD) {
    f.link("Zapiš účtenku", "Filtr selhal?");
    f.link("Filtr selhal?", "Upozornění (filtr)", 0);
    f.link("Upozornění (filtr)", "Ulož upozornění (filtr)");
  }
  f.link("Řádek (Sheets)", "Zapiš do Google Sheets");
  f.link("Zapiš do Google Sheets", "Účtenka (Sheets)");
  f.link("Účtenka (Sheets)", "Zapiš účtenku (Sheets)");
  f.link("Zapiš účtenku (Sheets)", "Poslat e-maily? (google)");
  f.link("Poslat e-maily? (google)", "Souhrn týmu", 0);
  f.link("Souhrn týmu", "Potvrdit zákazníkovi?");
  f.link("Potvrdit zákazníkovi?", "Potvrzení zákazníkovi", 0);
  if (PUBLIC) {
    f.link("Ulož odchozí poštu", "Text pro návštěvníka");
    f.link("Poslat e-maily? (local)", "Text pro návštěvníka", 1);
    f.link("Zahodit", "Text pro návštěvníka");
  }
  intakeNotes(f);
  // Time saved (the Overview's "Time saved" column, n8n's insights): a fixed 5 minutes per production run. It is an
  // estimate of a person reading one inquiry, checking the firm in ARES and sorting it by hand, not a measurement.
  // n8n counts it for every successful run started by the form or a webhook, from the day it is set. The test build
  // goes without it: its runs come through the lead-test webhook (test/e2e.js, test/eval/run.js) under the same
  // workflow id, and would add their minutes to the owner's Overview. Local tries of the public build
  // (--public --out test/out/<dir>) keep it, like the server copy they stand in for.
  const timeSaved = TEST ? {} : { timeSavedMode: "fixed", timeSavedPerExecution: 5 };
  return f.json({ errorWorkflow: "LeadErrors000001", ...timeSaved });
}

// =================================================================================================================
// 2. Morning report
// =================================================================================================================
function report() {
  const f = new Flow("LeadReport000001", "Poptávky 2: ranní přehled");
  const X = (i) => i * 240;
  f.note("Popis", [X(0), -320], "## Ranní přehled\n\nKaždý den v 7:30 (Europe/Prague): poptávky od včerejšího přehledu podle kategorie a priority, seznam těch s vysokou prioritou a počet poptávek, u kterých selhal filtr osobních údajů (účtenky s důvodem `filter_down`). Nastavení musí odpovídat workflow 1. Testovací webhook `report-test` (jen po `npm run load:test`) přijme vlastní řádky, účtenky a čas.", 560, 240, 5);
  f.add("Každý den 7:30", "n8n-nodes-base.scheduleTrigger", 1.2, [X(0), 0], {
    rule: { interval: [{ field: "cronExpression", expression: "0 30 7 * * *" }] },
  });
  testWebhook(f, "Test (JSON)", [X(0), 200], "report-test");
  settingsNode(f, [X(1), 100]);
  // Test mode means the test webhook fired, the same check as in report.js; the schedule reads the stored leads.
  switchOn(f, "Odkud řádky?", [X(2), 100], "={{ $('Test (JSON)').isExecuted ? 'test' : $json.config.output }}", ["test", "local", "google"]);
  tableRead(f, "Načti poptávky", [X(3), 0], TABLE_LEADS);
  f.add("Načti z Google Sheets", "n8n-nodes-base.googleSheets", 4.7, [X(3), 200], {
    documentId: { __rl: true, mode: "url", value: "={{ $('Nastavení').first().json.config.sheetUrl }}" },
    sheetName: { __rl: true, mode: "name", value: "Poptávky" },
    options: {},
  }, { executeOnce: true, alwaysOutputData: true });
  // The receipts are in the Data Table on both outputs: their filter_down count goes into the report.
  tableRead(f, "Načti účtenky", [X(4), 100], TABLE_RECEIPTS);
  code(f, "Sestav přehled", [X(5), 100], "report.js");
  switchOn(f, "Kam s přehledem?", [X(6), 100], "={{ $json.route }}", ["test", "local", "google"]);
  respond(f, "Odpověď testu", [X(7), -60], "={{ { mode: $json.mode, report: $json.report } }}");
  toItems(f, "Přehled", [X(7), 100], "$json.outbox");
  tableInsert(f, "Ulož odchozí poštu", [X(8), 100], TABLE_OUTBOX);
  gmail(f, "Pošli přehled", [X(7), 260], "={{ $json.config.teamEmail }}", "={{ $json.report.subject }}", "={{ $json.report.html }}");
  f.link("Každý den 7:30", "Nastavení");
  f.link("Test (JSON)", "Nastavení");
  f.link("Nastavení", "Odkud řádky?");
  f.link("Odkud řádky?", "Sestav přehled", 0);
  f.link("Odkud řádky?", "Načti poptávky", 1);
  f.link("Odkud řádky?", "Načti z Google Sheets", 2);
  f.link("Načti poptávky", "Načti účtenky");
  f.link("Načti z Google Sheets", "Načti účtenky");
  f.link("Načti účtenky", "Sestav přehled");
  f.link("Sestav přehled", "Kam s přehledem?");
  f.link("Kam s přehledem?", "Odpověď testu", 0);
  f.link("Kam s přehledem?", "Přehled", 1);
  f.link("Kam s přehledem?", "Pošli přehled", 2);
  f.link("Přehled", "Ulož odchozí poštu");
  return f.json({ errorWorkflow: "LeadErrors000001" });
}

// =================================================================================================================
// 3. Errors
// =================================================================================================================
function errors() {
  const f = new Flow("LeadErrors000001", "Poptávky 3: chyby");
  const X = (i) => i * 240;
  f.note("Popis", [X(0), -260], "## Chyby\n\nKdyž workflow 1 nebo 2 selže, tým dostane upozornění s odkazem na spuštění (poptávka se tak neztratí bez povšimnutí). Nastavení musí odpovídat workflow 1.", 420, 160, 5);
  f.add("Při chybě", "n8n-nodes-base.errorTrigger", 1, [X(0), 0], {});
  settingsNode(f, [X(1), 0]);
  code(f, "Popis chyby", [X(2), 0], "error.js");
  switchOn(f, "Kam s upozorněním?", [X(3), 0], "={{ $json.route }}", ["local", "google"]);
  toItems(f, "Upozornění", [X(4), -80], "$json.outbox");
  tableInsert(f, "Ulož odchozí poštu", [X(5), -80], TABLE_OUTBOX);
  gmail(f, "Pošli upozornění", [X(4), 100], "={{ $json.config.teamEmail }}", "={{ $json.alert.subject }}", "={{ $json.alert.html }}");
  f.link("Při chybě", "Nastavení");
  f.link("Nastavení", "Popis chyby");
  f.link("Popis chyby", "Kam s upozorněním?");
  f.link("Kam s upozorněním?", "Upozornění", 0);
  f.link("Kam s upozorněním?", "Pošli upozornění", 1);
  f.link("Upozornění", "Ulož odchozí poštu");
  return f.json();
}

// =================================================================================================================
// 0. Tables (local mode): create both Data Tables once; and a test webhook that returns their rows
// =================================================================================================================
function tables() {
  const f = new Flow("LeadTables000001", "Poptávky 0: tabulky (příprava a kontrola)");
  const X = (i) => i * 240;
  f.note("Popis", [X(0), -260], "## Tabulky pro lokální režim\n\n`POST /webhook/setup-tables` založí tabulky `poptavky`, `odchozi_posta`, `ai_volani` (počítadlo pro denní limit AI) a `uctenky` (účtenky rozhodnutí), když ještě nejsou. `POST /webhook/tables-test` vrátí pro testy obsah tabulek poptávek, odchozí pošty a účtenek; zapíná ho jen `npm run load:test`.", 460, 180, 5);
  webhook(f, "Založ tabulky", [X(0), 0], "setup-tables");
  tableCreate(f, "Tabulka poptávek", [X(1), 0], TABLE_LEADS, LEAD_COLUMNS);
  tableCreate(f, "Tabulka odchozí pošty", [X(2), 0], TABLE_OUTBOX, OUTBOX_COLUMNS);
  tableCreate(f, "Tabulka volání AI", [X(3), 0], TABLE_AI, AI_COLUMNS);
  tableCreate(f, "Tabulka účtenek", [X(4), 0], TABLE_RECEIPTS, RECEIPT_COLUMNS);
  respond(f, "Hotovo", [X(5), 0], `={{ { "ok": true, "tables": ${JSON.stringify([TABLE_LEADS, TABLE_OUTBOX, TABLE_AI, TABLE_RECEIPTS])} } }}`);
  testWebhook(f, "Obsah tabulek", [X(0), 220], "tables-test");
  tableRead(f, "Poptávky", [X(1), 220], TABLE_LEADS);
  tableRead(f, "Odchozí pošta", [X(2), 220], TABLE_OUTBOX);
  tableRead(f, "Účtenky", [X(3), 220], TABLE_RECEIPTS);
  // "Always output data" gives one {} item for an empty table; uctenky has no prijato, so its rows are kept by createdAt.
  respond(f, "Vrať obsah", [X(4), 220], "={{ { leads: $('Poptávky').all().map(i => i.json).filter(r => r.prijato), outbox: $('Odchozí pošta').all().map(i => i.json).filter(r => r.prijato), receipts: $('Účtenky').all().map(i => i.json).filter(r => r.createdAt) } }}");
  f.link("Založ tabulky", "Tabulka poptávek");
  f.link("Tabulka poptávek", "Tabulka odchozí pošty");
  f.link("Tabulka odchozí pošty", "Tabulka volání AI");
  f.link("Tabulka volání AI", "Tabulka účtenek");
  f.link("Tabulka účtenek", "Hotovo");
  f.link("Obsah tabulek", "Poptávky");
  f.link("Poptávky", "Odchozí pošta");
  f.link("Odchozí pošta", "Účtenky");
  f.link("Účtenky", "Vrať obsah");
  return f.json();
}

// =================================================================================================================
// 4. Clean-up (public demo only): every hour, delete the stored rows older than KEEP_HOURS from all four tables, and
// from the two Google Sheets copies when their IDs are set
// =================================================================================================================
function cleanup() {
  const f = new Flow("LeadCleanup00001", "Poptávky 4: úklid (veřejná ukázka)");
  const X = (i) => i * 240;
  f.note("Popis", [X(0), -260], `## Úklid\n\nKaždou hodinu (v čase hh:15) smaže ze všech čtyř tabulek řádky starší než ${KEEP_HOURS} hodin, tedy 7 dní (podle systémového sloupce createdAt). Data z veřejné ukázky se tak nedrží déle, než slibují informace o zpracování údajů. Počítá se v hodinách: 7 kalendářních dní v pražském čase by při změně letního času měřilo 167 nebo 169 hodin.\n\nV hh:20 (soukromý list) a hh:02 (veřejný přehled, který uvádí jen celé hodiny) totéž v souborech Google Sheets, jen když je v nastavení jejich ID. Řádek bez čitelného času ve sloupci času, nebo s časem v budoucnosti, zůstane a spuštění skončí chybou s čísly řádků (upozornění pošle workflow 3).\n\n**Spustit ručně** jen mezi hh:30 a hh:55: dvě souběžná mazání téhož listu by smazala novější řádky.`, 460, 300, 5);
  // Hourly rather than nightly, so no row outlives the promised 7 days by more than an hour.
  f.add("Každou hodinu", "n8n-nodes-base.scheduleTrigger", 1.2, [X(0), 0], {
    rule: { interval: [{ field: "cronExpression", expression: "0 15 * * * *" }] },
  });
  const purge = (name, pos, table) =>
    f.add(name, "n8n-nodes-base.dataTable", 1.1, pos, {
      resource: "row",
      operation: "deleteRows",
      dataTableId: { __rl: true, mode: "name", value: table },
      matchType: "allConditions",
      filters: { conditions: [{ keyName: "createdAt", condition: "lt", keyValue: `={{ $now.minus({ hours: ${KEEP_HOURS} }).toISO() }}` }] },
      options: {},
    }, { executeOnce: true, alwaysOutputData: true });
  // Also runnable by hand from the editor (the CLI's `n8n execute` cannot run Data Table nodes).
  f.add("Spustit ručně", "n8n-nodes-base.manualTrigger", 1, [X(0), 200], {});
  purge("Smaž staré poptávky", [X(1), 0], TABLE_LEADS);
  purge("Smaž starou poštu", [X(2), 0], TABLE_OUTBOX);
  purge("Smaž stará volání AI", [X(3), 0], TABLE_AI);
  // The receipt rows go too; their sealed day files stay (they hold only counts and hashes).
  purge("Smaž staré účtenky", [X(4), 0], TABLE_RECEIPTS);
  f.link("Každou hodinu", "Smaž staré poptávky");
  f.link("Spustit ručně", "Smaž staré poptávky");
  f.link("Smaž staré poptávky", "Smaž starou poštu");
  f.link("Smaž starou poštu", "Smaž stará volání AI");
  f.link("Smaž stará volání AI", "Smaž staré účtenky");
  // The Google Sheets copies, each sheet from its own hourly trigger: a failure in one (Google refuses, or rows whose
  // time cannot be read) leaves the other and the tables alone. Read the whole tab, delete the old runs of rows bottom
  // first, then report the rows that were kept (that node fails the run, so the error workflow alerts the team).
  const sheetsCleanup = (sheet, y, minute, labels) => {
    const [trigger, settings, gate, read, plan, del, report] = labels;
    const source = `$('${settings}').first().json`;
    f.add(trigger, "n8n-nodes-base.scheduleTrigger", 1.2, [X(0), y], {
      rule: { interval: [{ field: "cronExpression", expression: `0 ${minute} * * * *` }] },
    });
    settingsNode(f, [X(1), y], [], settings);
    sheetsGate(f, gate, [X(2), y], source, sheet);
    sheetsRead(f, read, [X(3), y], source, sheet);
    code(f, plan, [X(4), y], "sheets-clean.js", { sheet });
    sheetsDelete(f, del, [X(5), y], source, sheet);
    code(f, report, [X(4), y + 140], "sheets-report.js", { sheet });
    f.link(trigger, settings);
    f.link("Spustit ručně", settings);
    f.link(settings, gate);
    f.link(gate, read, 0);
    f.link(read, plan);
    f.link(read, report);
    f.link(plan, del);
  };
  sheetsCleanup("private", 420, 20, ["Každou hodinu (soukromý list)", "Nastavení (soukromý list)", "Soukromý list?", "Načti soukromý list", "Staré řádky (soukromý list)", "Smaž řádky (soukromý list)", "Hlášení (soukromý list)"]);
  // The public sheet holds whole hours, so its rows go once their hour is 168 hours past: just after the full hour,
  // they stay at most about an hour past the 168, like the tables' and the private sheet's.
  sheetsCleanup("public", 700, 2, ["Každou hodinu (veřejný list)", "Nastavení (veřejný list)", "Veřejný list?", "Načti veřejný list", "Staré řádky (veřejný list)", "Smaž řádky (veřejný list)", "Hlášení (veřejný list)"]);
  // The deletion nodes output every row they delete, so a saved run would keep a copy of what it removed: runs
  // started by hand and failed runs keep no data here (the error alert still names the failed node).
  return f.json({ errorWorkflow: "LeadErrors000001", saveManualExecutions: false, saveDataErrorExecution: "none" });
}

// =================================================================================================================
// 5. Seal of the day (every build): the host cron job demo-seal asks for each finished UTC day's sealed receipts
// =================================================================================================================
function seal() {
  const f = new Flow("LeadSeal00000001", "Poptávky 5: pečeť dne");
  const X = (i) => i * 240;
  f.note("Popis", [X(0), -300], [
    "## Pečeť dne",
    "`POST /webhook/pecet-dne` s `{\"date\": \"RRRR-MM-DD\", \"prev_root\": \"<64 hex>\"}` volá jen hodinový cron `demo-seal` na serveru (nginx cesty `/webhook/` nepouští). Workflow přečte účtenky daného dne UTC z tabulky `uctenky`, seřadí je, zřetězí otisky SHA-256 a vrátí denní soubor s kořenem. Nic nezapisuje: soubory zveřejňuje a přes OpenTimestamps ukotvuje cron, který vše nejdřív sám přepočítá.",
    "Den lze zapečetit od 00:30 UTC následujícího dne (dřív 409). Testovací webhook `pecet-test` (jen po `npm run load:test`) přijme i vlastní `rows` a čas `now`.",
  ].join("\n\n"), 520, 240, 5);
  webhook(f, "Pečeť (cron)", [X(0), 0], "pecet-dne");
  testWebhook(f, "Test (JSON)", [X(0), 200], "pecet-test");
  code(f, "Zkontroluj den", [X(1), 100], "seal-check.js");
  ifTrue(f, "Platný den?", [X(2), 100], "={{ $json.ok }}");
  switchOn(f, "Odkud účtenky?", [X(3), 0], "={{ $json.source }}", ["test", "table"]);
  // Must Match "All Conditions" set explicitly: the default, Any Condition, would match every row (gte OR lt).
  // The bounds end in Z: the node parses them in n8n's main process, which runs in Prague time.
  f.add("Účtenky dne", "n8n-nodes-base.dataTable", 1.1, [X(4), 100], {
    resource: "row",
    operation: "get",
    dataTableId: { __rl: true, mode: "name", value: TABLE_RECEIPTS },
    matchType: "allConditions",
    filters: {
      conditions: [
        { keyName: "createdAt", condition: "gte", keyValue: "={{ $('Zkontroluj den').first().json.from }}" },
        { keyName: "createdAt", condition: "lt", keyValue: "={{ $('Zkontroluj den').first().json.to }}" },
      ],
    },
    returnAll: true,
  }, { executeOnce: true, alwaysOutputData: true });
  code(f, "Zapečeť den", [X(5), 0], "seal.js");
  respond(f, "Odpověď", [X(6), 100], "={{ $json.body }}", { responseCode: "={{ $json.status }}" });
  f.link("Pečeť (cron)", "Zkontroluj den");
  f.link("Test (JSON)", "Zkontroluj den");
  f.link("Zkontroluj den", "Platný den?");
  f.link("Platný den?", "Odkud účtenky?", 0);
  f.link("Platný den?", "Odpověď", 1);
  f.link("Odkud účtenky?", "Zapečeť den", 0);
  f.link("Odkud účtenky?", "Účtenky dne", 1);
  f.link("Účtenky dne", "Zapečeť den");
  f.link("Zapečeť den", "Odpověď");
  // A failed run would keep the receipt rows it read (days D - 1 and D) for 168 hours counted from the run, so up to
  // about a week past the 168 hours promised for everything stored (a catch-up seals a day up to 7 days late). Like
  // the clean-up, it keeps no data; demo-seal logs the HTTP status and the error workflow still names the node.
  return f.json({ errorWorkflow: "LeadErrors000001", saveManualExecutions: false, saveDataErrorExecution: "none" });
}

function main() {
  const built = buildVersions({ variant: VARIANT, config: CONFIG });
  if (PRINT_VERSIONS) {
    process.stdout.write(`${built.manifest}\nprompt ${built.prompt}\nworkflow ${built.workflow}\nfilter ${built.filter || "(none)"}\n`);
    return;
  }
  VERSIONS = { prompt: built.prompt, workflow: built.workflow, filter: built.filter };
  const out = resolve(ROOT, OUT_REL);
  mkdirSync(out, { recursive: true });
  const flows = { "0-tabulky.json": tables(), "1-prijem.json": intake(), "2-ranni-prehled.json": report(), "3-chyby.json": errors(), "5-pecet.json": seal() };
  if (PUBLIC) {
    // The public demo has no team to read a morning report, and the stored report would keep the summaries of
    // high-priority leads up to a day past the 7 days the privacy notice promises (it is written a day after them).
    // remote-deploy.sh unpublishes the copy an earlier deploy left on the server.
    delete flows["2-ranni-prehled.json"];
    flows["4-uklid.json"] = cleanup();
  }
  // A workflow left out of this build must not linger from an earlier one (deploy.sh ships the whole folder).
  for (const file of readdirSync(out)) {
    if (file.endsWith(".json") && !(file in flows)) rmSync(join(out, file));
  }
  const kind = `${TEST ? " (test webhooks on)" : PUBLIC ? " (public demo)" : ""}${NO_AI ? " (AI off)" : ""}${SHIELD ? ` (filter ${CONFIG.shieldUrl})` : " (no filter)"}${CLAUDE_STUB ? ` (Claude stub on port ${CLAUDE_STUB_PORT})` : ""}`;
  for (const [file, wf] of Object.entries(flows)) {
    writeFileSync(join(out, file), JSON.stringify(wf, null, 2) + "\n");
    console.log(`${OUT_REL}/${file}: ${wf.nodes.length} nodes${kind}`);
  }
  console.log(`versions (${VARIANT}): prompt ${VERSIONS.prompt.slice(0, 12)}, workflow ${VERSIONS.workflow.slice(0, 12)}, filter ${VERSIONS.filter ? VERSIONS.filter.slice(0, 12) : "(none)"}`);
}

// Run only as a script: the unit tests import the version functions.
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) main();
