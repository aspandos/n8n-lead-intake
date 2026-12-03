// The gate of the Google Sheets copy (README.md, "Kopie do Google Sheets"): with an empty file ID, no Google node
// runs. build.js writes the gates and the copy nodes from these expressions; npm run validate and the unit tests check
// the built workflows with googleGateProblems().
export const SHEETS_GATE_KEYS = ["sheetsPrivateId", "sheetsPublicId"];
// build.js --sheets-fail points both copies at this file, which does not exist: the free local check that a failed
// copy changes nothing (test/e2e.js --sheets-fail). validate fails if it reaches a build that gets published.
export const SHEETS_FAIL_ID = "sheets-fail-test-not-a-real-file-000000000";
// build.js --sheets-local points the copies at the owner's two local test files (made 4 Nov 2026, restricted, shared
// with the service account only): "Poptávky TEST lokální (soukromé)" and "(veřejný přehled)". The free local check
// that a real copy reaches Google (test/e2e.js --sheets-local). Never the server's files; validate fails if they
// reach server/workflows.
export const LOCAL_TEST_SHEETS = Object.freeze({
  sheetsPrivateId: "1cfdqFSw2PmcyWRGhjJ-_ItLQpPayq6aVwPjlDG84RH0",
  sheetsPublicId: "1ecMKXEi3SoKG8BQ6AUIdd2IvmY9jhGOfnQThmTzZGpc",
});

const GOOGLE = "n8n-nodes-base.googleSheets";
const IF = "n8n-nodes-base.if";
const INTAKE_ID = "LeadIntake000001";
const CLEANUP_ID = "LeadCleanup00001";
const STORE = "Ulož poptávku";

/** The IF condition: true only when the setting holds something other than spaces. `source` is an n8n expression. */
export const gateExpression = (source, key) => `={{ String(${source}.config.${key} ?? '').trim() !== '' }}`;
/** The document ID the copy and clean-up nodes read: the same setting from the same node as their gate. */
export const documentIdExpression = (source, key) => `={{ String(${source}.config.${key} ?? '').trim() }}`;

const GATE = /^=\{\{ String\((.+)\.config\.(\w+) \?\? ''\)\.trim\(\) !== '' \}\}$/;
const DOC = /^=\{\{ String\((.+)\.config\.(\w+) \?\? ''\)\.trim\(\) \}\}$/;

/**
 * { source, key } of a gate IF node, or null. A disabled IF passes its input to output 0 (n8n's handleDisabledNode),
 * and one that continues on error sends the item to output 0 when its expression fails, so neither counts as a gate.
 */
export function gateOf(node) {
  if (node?.type !== IF || node.disabled === true) return null;
  if (node.onError !== undefined && node.onError !== "stopWorkflow") return null;
  const conds = node.parameters?.conditions?.conditions;
  if (!Array.isArray(conds) || conds.length !== 1 || node.parameters.conditions.combinator !== "and") return null;
  const c = conds[0];
  if (c.operator?.type !== "boolean" || c.operator?.operation !== "true") return null;
  const m = GATE.exec(String(c.leftValue ?? ""));
  return m && SHEETS_GATE_KEYS.includes(m[2]) ? { source: m[1], key: m[2] } : null;
}

/** { source, key } of a Google Sheets node's document ID when it reads a sheets setting, or null. */
export function documentOf(node) {
  const m = DOC.exec(String(node?.parameters?.documentId?.value ?? ""));
  return m && SHEETS_GATE_KEYS.includes(m[2]) ? { source: m[1], key: m[2] } : null;
}

/**
 * The problems of one built workflow (an empty list when it is fine):
 * - a Google Sheets node reachable from "Ulož poptávku", or from a trigger of the clean-up, without passing the true
 *   output of a gate;
 * - a Google Sheets node behind a gate that reads another setting, or the same setting from another node;
 * - a Google Sheets node that reads a sheets setting anywhere outside its gate;
 * - in the intake, a gated copy without its error output (continueErrorOutput, wired to a node), so a Google error
 *   would fail the run;
 * - in the clean-up, a Google node that retries (retryOnFail or maxTries): a delete run twice, after the rows below
 *   it moved up, would delete newer rows.
 */
export function googleGateProblems(wf) {
  const nodes = new Map((wf.nodes ?? []).map((n) => [n.name, n]));
  const outs = (name) => (wf.connections?.[name]?.main ?? []).map((list) => (list ?? []).map((c) => c.node));
  const problems = [];
  const triggers = [...nodes.values()].filter((n) => /trigger$/i.test(n.type) || n.type === "n8n-nodes-base.webhook" || n.type === "n8n-nodes-base.formTrigger").map((n) => n.name);
  // Everything reachable without passing a gate's true output.
  const walk = (starts) => {
    const seen = new Set();
    const todo = [...starts];
    while (todo.length) {
      const name = todo.pop();
      if (seen.has(name) || !nodes.has(name)) continue;
      seen.add(name);
      const all = outs(name);
      const next = gateOf(nodes.get(name)) ? all.slice(1) : all;
      for (const list of next) todo.push(...list);
    }
    return seen;
  };
  const watched = wf.id === CLEANUP_ID ? triggers : nodes.has(STORE) ? [STORE] : [];
  for (const name of walk(watched)) {
    if (nodes.get(name).type === GOOGLE) problems.push(`${name}: Google Sheets node after ${watched.join(", ")} without a sheets gate`);
  }
  const open = walk(triggers);
  for (const name of open) {
    const n = nodes.get(name);
    if (n.type === GOOGLE && documentOf(n) && !problems.some((p) => p.startsWith(`${name}:`))) problems.push(`${name}: reads ${documentOf(n).key} without its gate`);
  }
  // Behind each gate: every Google node reads that gate's setting from the same node.
  for (const gate of [...nodes.values()].filter(gateOf)) {
    const { source, key } = gateOf(gate);
    const behind = new Set();
    const todo = [...(outs(gate.name)[0] ?? [])];
    while (todo.length) {
      const name = todo.pop();
      if (behind.has(name) || !nodes.has(name)) continue;
      behind.add(name);
      for (const list of outs(name)) todo.push(...list);
    }
    for (const name of behind) {
      const n = nodes.get(name);
      if (n.type !== GOOGLE) continue;
      const doc = documentOf(n);
      if (!doc || doc.key !== key || doc.source !== source) problems.push(`${name}: behind gate ${gate.name} (${key}) but its document ID is ${n.parameters?.documentId?.value}`);
      if (wf.id === INTAKE_ID && (n.onError !== "continueErrorOutput" || !(outs(name)[1] ?? []).length)) {
        problems.push(`${name}: a Google error would fail the run (needs onError continueErrorOutput and a node on its error output)`);
      }
    }
  }
  if (wf.id === CLEANUP_ID) {
    for (const n of nodes.values()) {
      if (n.type === GOOGLE && (n.retryOnFail === true || n.maxTries !== undefined)) problems.push(`${n.name}: retries (retryOnFail or maxTries); a repeated deletion would hit newer rows`);
    }
  }
  return problems;
}

/**
 * The problems of the copy's file IDs (an empty list when they are fine). `local` is the local build's config
 * (DEFAULTS), `pub` the public build's; either may be null to check one build alone. The --sheets-fail test file is
 * left alone (it points both copies at the same file that does not exist).
 * - one build's private and public copy in the same file: the private row would land where anyone with the link can
 *   read it;
 * - a file the local build and the public build both write to: local rows hold names and e-mails, the local build has
 *   no clean-up, and its receipts never reach /overeni.
 */
export function sheetsIdProblems(local, pub) {
  return [
    ...[["local build", local], ["public build", pub]].map(([label, config]) => sameSheetFile(config, label)).filter(Boolean),
    ...sharedSheetFiles(local, pub),
  ];
}

const sheetId = (config, key) => {
  const v = String(config?.[key] ?? "").trim();
  return v === SHEETS_FAIL_ID ? "" : v;
};

/** The problem of one config (`label`: where it is) whose two copies write to the same file, or "". */
export function sameSheetFile(config, label = "settings") {
  const a = config ? sheetId(config, "sheetsPrivateId") : "";
  return a && a === sheetId(config, "sheetsPublicId")
    ? `${label}: sheetsPrivateId and sheetsPublicId are the same file, so the private row would land in the public overview`
    : "";
}

/** The problems of a local and a public config that write to the same file (an empty list when they do not). */
export function sharedSheetFiles(local, pub) {
  if (!local || !pub) return [];
  const server = new Set(SHEETS_GATE_KEYS.map((k) => sheetId(pub, k)).filter(Boolean));
  return SHEETS_GATE_KEYS.filter((key) => server.has(sheetId(local, key))).map((key) =>
    `${key}: the local build writes to a file of the public build; put the server's files in PUBLIC_SETTINGS only (local rows hold names and e-mails, are never cleaned up, and their receipts are not on /overeni)`);
}
