// The gate of the personal-data filter (DESIGN-SHIELD.md 4.8): in a build with the filter on (config.shield), the
// message reaches Claude only through the filter, and a retry only through "Počkej"; the builds that get published
// call the real API and their own filter address. build.js builds the nodes; npm run validate and the unit tests check
// every built intake with shieldProblems(). It reads no file, so the tests can check edited copies of a build. The
// design's checks of docker-compose.yml and n8n.env come with the server kit (phase 2).
export const CLAUDE = "Claude";
export const FILTER_NODES = Object.freeze({
  hide: "Skryj osobní údaje",
  hidden: "Výsledek skrytí",
  gate: "Skryto?",
  answered: "Claude odpověděl?",
  restore: "Vrať údaje",
  restored: "Výsledek vrácení",
});
const EVALUATE = "Vyhodnoť AI";
const RETRY = "Znovu?";
const WAIT = "Počkej";
const SETTINGS = "Nastavení";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
// The credential the owner pastes the key into (build.js ANTHROPIC_CREDENTIAL; load.js imports it empty).
export const ANTHROPIC_CREDENTIAL = Object.freeze({ id: "AnthropicDemo001", name: "Anthropic (demo)" });
// The request "Výsledek skrytí" built from the hidden text (a retry reuses it), and nothing else.
export const CLAUDE_BODY = "={{ JSON.stringify($json.anthropicRequest) }}";
export const CLAUDE_HEADERS = "={{ JSON.stringify($json.anthropicHeaders) }}";
// The filter's address per folder (build.js DEFAULTS.shieldUrl and PUBLIC_SETTINGS.shieldUrl; the unit test compares
// them with the built settings), and --shield-down's closed port.
export const SHIELD_URLS = Object.freeze({ local: "http://127.0.0.1:8077", server: "http://shield:8077" });
export const SHIELD_DOWN_URL = "http://127.0.0.1:9";
// --claude-stub <port>: the local stub of test/e2e.js, called without any credential.
const STUB_URL = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1\/messages$/;
const GATE_EXPRESSION = "={{ $json.ok }}";
// "Claude odpověděl?" sends every good AI answer through the restore, a held map of nothing included, so the draft
// markers and the leftover checks run on every answer (review point 13).
const ANSWERED_EXPRESSION = "={{ $json.aiResult.ok }}";
const HEX64 = /^[0-9a-f]{64}$/;

const HTTP = "n8n-nodes-base.httpRequest";
const CODE = "n8n-nodes-base.code";
const IF = "n8n-nodes-base.if";
const WAIT_TYPE = "n8n-nodes-base.wait";
const KINDS = ["local", "server", "test"];
const WHERE = { local: "workflows/", server: "server/workflows/", test: "a test build" };

// The chain of a build with the filter, in order, with each node's type.
const CHAIN = [
  [FILTER_NODES.hide, HTTP],
  [FILTER_NODES.hidden, CODE],
  [FILTER_NODES.gate, IF],
  [CLAUDE, HTTP],
  [EVALUATE, CODE],
  [RETRY, IF],
  [WAIT, WAIT_TYPE],
  [FILTER_NODES.answered, IF],
  [FILTER_NODES.restore, HTTP],
  [FILTER_NODES.restored, CODE],
];
// The filter's two calls never error and pass their error item on, and the Code node after each fails closed;
// Claude's failed call goes to "Vyhodnoť AI" as it did before the filter. Every other node of the chain must stop
// the run on an error: one that continued would pass an item on that its next node was never meant to see.
const MAY_CONTINUE = new Set([FILTER_NODES.hide, FILTER_NODES.restore, CLAUDE]);
// The only inputs these nodes may have ("#0" is an IF's true output). With them, every item that reaches Claude came
// through "Skryto?" or round the retry loop that starts at Claude.
const INPUTS = [
  [CLAUDE, [`${FILTER_NODES.gate}#0`, `${WAIT}#0`]],
  [WAIT, [`${RETRY}#0`]],
  [FILTER_NODES.gate, [`${FILTER_NODES.hidden}#0`]],
  [FILTER_NODES.hidden, [`${FILTER_NODES.hide}#0`]],
  [FILTER_NODES.restore, [`${FILTER_NODES.answered}#0`]],
  [FILTER_NODES.restored, [`${FILTER_NODES.restore}#0`]],
];

/** "local" (workflows/), "server" (server/workflows/), "test" (a folder under test/out/), or null. */
export function dirKind(dir) {
  const d = String(dir ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (d === "workflows") return "local";
  if (d === "server/workflows") return "server";
  return /^test\/out\/[^/]/.test(d) ? "test" : null;
}

/** Whether n8n passes an item on when the node fails: onError other than stopWorkflow, or the older continueOnFail. */
const continues = (node) => (node.onError !== undefined && node.onError !== "stopWorkflow") || node.continueOnFail === true;

/**
 * Whether an IF node's one condition is "<expression> is true": "={{ $json.ok }}" for "Skryto?" (the check
 * "Výsledek skrytí" answers), "={{ $json.aiResult.ok }}" for "Claude odpověděl?".
 */
function gateCondition(node, expression = GATE_EXPRESSION) {
  const conds = node?.parameters?.conditions?.conditions;
  if (!Array.isArray(conds) || conds.length !== 1 || node.parameters.conditions.combinator !== "and") return false;
  const c = conds[0];
  return c?.operator?.type === "boolean" && c.operator.operation === "true" && c.leftValue === expression;
}

/**
 * Whether "Skryto?" stops an item at its true output. A disabled IF passes its input to output 0 (n8n's
 * handleDisabledNode), and one that continues on error sends the item to output 0 when its expression fails.
 */
const isGate = (node) => node?.type === IF && node.disabled !== true && !continues(node) && gateCondition(node);

/** The `config` object of the "Nastavení" node, or null. */
function configOf(wf) {
  const node = (wf.nodes ?? []).find((n) => n.name === SETTINGS);
  const a = node?.parameters?.assignments?.assignments?.find((x) => x.name === "config");
  try { return a ? JSON.parse(a.value) : null; } catch { return null; }
}

/** [path, value] of every expression (a string starting with "=") in a node's parameters. */
function expressions(value, path = "") {
  if (typeof value === "string") return value.startsWith("=") ? [[path, value]] : [];
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => expressions(v, path ? `${path}.${k}` : k));
  return [];
}

const list = (items) => (items.length ? items.join(", ") : "none");

/**
 * The problems of one built workflow (an empty list when it is fine, and for a workflow with no AI and no filter
 * node). `kind` is its folder's dirKind(); `filter` the hash in server/shield/SOURCE.json; `publicShield` whether
 * build.js's PUBLIC_SETTINGS.shield is true.
 *
 * Every build:
 * - the only node that calls the Anthropic API is "Claude";
 * - "Claude" posts to the API with the "Anthropic (demo)" credential; a test build may post to the --claude-stub
 *   address on 127.0.0.1 instead, without any credential;
 * - workflows/ is built with the filter (the local build always has it); server/workflows/ has it only while
 *   PUBLIC_SETTINGS.shield is true (a copy whose settings have no `shield` key is from before the filter: off).
 *
 * A build with the filter (config.shield true, or any filter node):
 * - every node of the chain is there, of its type, enabled, and stops the run on an error, except the filter's two
 *   HTTP calls and Claude;
 * - Claude's inputs are only "Skryto?" (true) and "Počkej"; "Počkej"'s only "Znovu?" (true); "Skryto?"'s only
 *   "Výsledek skrytí", and that one's only "Skryj osobní údaje"; "Vrať údaje"'s only "Claude odpověděl?" (true), and
 *   "Výsledek vrácení"'s only "Vrať údaje";
 * - "Skryto?" checks ={{ $json.ok }}, and no path from a trigger reaches Claude without passing its true output;
 * - "Claude odpověděl?" checks ={{ $json.aiResult.ok }} and nothing else, so no good answer skips the restore;
 * - Claude's body is exactly ={{ JSON.stringify($json.anthropicRequest) }}, and its only other expression is the
 *   headers from $json.anthropicHeaders;
 * - both filter calls post to the folder's own filter address (server/workflows/ http://shield:8077, workflows/
 *   http://127.0.0.1:8077; a test build also the --shield-down port or the server's name);
 * - config.versions.filter is the vendored filter's hash.
 */
export function shieldProblems(wf, { kind, filter = "", publicShield = false } = {}) {
  if (!KINDS.includes(kind)) return [`unknown folder kind ${JSON.stringify(kind)} (${KINDS.join(", ")})`];
  const nodes = new Map((wf?.nodes ?? []).map((n) => [n.name, n]));
  const inputsOf = (name) => Object.entries(wf.connections ?? {})
    .flatMap(([from, c]) => (c?.main ?? []).flatMap((targets, i) => (targets ?? []).filter((t) => t?.node === name).map(() => `${from}#${i}`)))
    .sort();
  const outs = (name) => (wf.connections?.[name]?.main ?? []).map((targets) => (targets ?? []).map((t) => t?.node));
  const published = kind !== "test";
  const claude = nodes.get(CLAUDE);
  const present = Object.values(FILTER_NODES).filter((name) => nodes.has(name));
  // Another way to the API would not pass the filter: a node with the Anthropic credential, or an HTTP node posting
  // there. (Code nodes only name the API in comments; they cannot call it.)
  const others = [...nodes.values()].filter((n) => n.name !== CLAUDE
    && (n.credentials?.anthropicApi !== undefined || (n.type === HTTP && /anthropic\.com/i.test(JSON.stringify(n.parameters?.url ?? "")))));
  if (!claude && !present.length && !others.length) return [];
  const problems = [];
  for (const n of others) problems.push(`${n.name}: calls the Anthropic API; only the "${CLAUDE}" node may, behind the filter`);

  if (!claude) problems.push(`${CLAUDE}: missing`);
  else {
    const p = claude.parameters ?? {};
    const creds = claude.credentials ?? {};
    const api = p.url === ANTHROPIC_URL && p.authentication === "predefinedCredentialType" && p.nodeCredentialType === "anthropicApi"
      && creds.anthropicApi?.id === ANTHROPIC_CREDENTIAL.id && Object.keys(creds).length === 1;
    const stub = STUB_URL.test(String(p.url ?? "")) && p.authentication === "none" && Object.keys(creds).length === 0;
    const target = `${JSON.stringify(p.url ?? null)} (authentication ${p.authentication ?? "none"}, credentials ${JSON.stringify(claude.credentials ?? null)})`;
    const want = `${ANTHROPIC_URL} with the ${ANTHROPIC_CREDENTIAL.name} credential (${ANTHROPIC_CREDENTIAL.id}) only`;
    if (published && !api) {
      problems.push(`${CLAUDE}: posts to ${target}; a build that gets published calls ${want}${stub ? ": rebuild without --claude-stub" : ""}`);
    } else if (!api && !stub) {
      problems.push(`${CLAUDE}: posts to ${target}; a test build calls ${want}, or the --claude-stub address on 127.0.0.1 without any credential`);
    }
  }

  const config = configOf(wf);
  const shieldOn = config?.shield === true;
  const filterBuild = shieldOn || present.length > 0;
  if (present.length && !shieldOn) problems.push(`${SETTINGS}: config.shield is not true, but the build has filter nodes (${present.join(", ")})`);
  if (kind === "local" && !filterBuild) problems.push(`${WHERE.local} is built without the filter (config.shield): the local build always sends the message through it`);
  if (kind === "server" && filterBuild && !publicShield) {
    problems.push(`${WHERE.server} has the filter, but PUBLIC_SETTINGS.shield is false: it goes on only with the owner's yes, the notice passage in server/www/soukromi.html and the server kit; rebuild plain --public`);
  }
  if (!filterBuild) return problems;

  for (const [name, type] of CHAIN) {
    const n = nodes.get(name);
    if (!n) { problems.push(`${name}: missing (a build with the filter needs it)`); continue; }
    if (n.type !== type) problems.push(`${name}: is ${n.type}, expected ${type}`);
    if (n.disabled === true) problems.push(`${name}: disabled (a disabled node passes its item on unchanged, a disabled IF to its true output)`);
    if (!MAY_CONTINUE.has(name) && continues(n)) {
      problems.push(`${name}: continues on error (${n.continueOnFail === true ? "continueOnFail" : `onError ${n.onError}`}); only the filter's two HTTP calls and ${CLAUDE} may`);
    }
  }
  for (const [name, want] of INPUTS) {
    const got = inputsOf(name);
    if (got.join("\n") !== [...want].sort().join("\n")) problems.push(`${name}: inputs ${list(got)}, expected only ${list(want)} (#0 is an IF's true output)`);
  }
  const gate = nodes.get(FILTER_NODES.gate);
  if (gate?.type === IF && !gateCondition(gate)) problems.push(`${FILTER_NODES.gate}: its condition is not the single check ${GATE_EXPRESSION} is true`);
  const answered = nodes.get(FILTER_NODES.answered);
  if (answered?.type === IF && !gateCondition(answered, ANSWERED_EXPRESSION)) {
    problems.push(`${FILTER_NODES.answered}: its condition is not the single check ${ANSWERED_EXPRESSION} is true (every good AI answer goes through the restore and its stand-in checks, a held map of nothing included)`);
  }
  // Everything a trigger reaches without passing the true output of a working "Skryto?".
  const triggers = [...nodes.values()].filter((n) => /trigger$/i.test(n.type) || n.type === "n8n-nodes-base.webhook").map((n) => n.name);
  const seen = new Set();
  const todo = [...triggers];
  while (todo.length) {
    const name = todo.pop();
    if (seen.has(name) || !nodes.has(name)) continue;
    seen.add(name);
    const all = outs(name);
    for (const targets of name === FILTER_NODES.gate && isGate(gate) ? all.slice(1) : all) todo.push(...targets);
  }
  if (seen.has(CLAUDE)) problems.push(`${CLAUDE}: reachable from a trigger without passing the true output of "${FILTER_NODES.gate}", so the message could reach it unfiltered`);

  if (claude) {
    const p = claude.parameters ?? {};
    if (p.sendBody !== true || p.specifyBody !== "json" || p.jsonBody !== CLAUDE_BODY) {
      problems.push(`${CLAUDE}: the body must be the JSON field jsonBody, exactly ${CLAUDE_BODY}; found ${JSON.stringify(p.jsonBody ?? null)} (sendBody ${p.sendBody}, specifyBody ${p.specifyBody})`);
    }
    for (const [path, value] of expressions(p)) {
      if (path === "jsonBody" || (path === "jsonHeaders" && value === CLAUDE_HEADERS)) continue;
      problems.push(`${CLAUDE}: ${path} is the expression ${value}; Claude reads only ${CLAUDE_BODY} and ${CLAUDE_HEADERS}`);
    }
  }

  const bases = kind === "test" ? [SHIELD_URLS.local, SHIELD_DOWN_URL, SHIELD_URLS.server] : [SHIELD_URLS[kind]];
  const used = new Set();
  for (const [name, path] of [[FILTER_NODES.hide, "/v1/hide"], [FILTER_NODES.restore, "/v1/restore"]]) {
    const n = nodes.get(name);
    if (!n) continue;
    const url = String(n.parameters?.url ?? "");
    const base = url.endsWith(path) ? url.slice(0, -path.length) : null;
    if (n.parameters?.method === "POST" && bases.includes(base)) { used.add(base); continue; }
    const hint = base === SHIELD_DOWN_URL ? ": a --shield-down build, rebuild without it" : "";
    problems.push(`${name}: ${n.parameters?.method ?? "GET"} ${JSON.stringify(url)}; ${WHERE[kind]} posts to ${bases.map((b) => `${b}${path}`).join(" or ")}${hint}`);
  }
  if (used.size > 1) problems.push(`the filter's two calls go to different addresses (${[...used].join(", ")})`);

  const expected = String(filter ?? "");
  const got = config?.versions?.filter;
  if (!HEX64.test(expected)) problems.push(`no filter hash to compare config.versions.filter with (server/shield/SOURCE.json "filter")`);
  else if (got !== expected) problems.push(`${SETTINGS}: config.versions.filter is ${JSON.stringify(got ?? null)}, expected ${expected} from server/shield/SOURCE.json: rebuild`);
  return problems;
}
