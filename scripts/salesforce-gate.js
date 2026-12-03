// The gate of the Salesforce record (README.md, "Záznam v Salesforce"): with config.salesforceEnabled anything but
// true, no Salesforce node runs. build.js writes the gate from this expression; npm run validate and the unit tests
// check the built workflows with salesforceProblems().
export const SALESFORCE_KEY = "salesforceEnabled";
// The OAuth2 credential (n8n type "Salesforce OAuth2 API") the node signs in with. load.js imports it empty from
// credentials/salesforce-empty.json; the owner fills it in the editor and clicks "Connect my account" (README.md).
export const SALESFORCE_CREDENTIAL = Object.freeze({ id: "SalesforceDemo01", name: "Salesforce (demo)" });
// build.js --salesforce-fail adds this custom field, which no org has, to the Lead: Salesforce refuses the record
// (INVALID_FIELD), or, while the credential is still empty, the node fails before any request. Either way no Lead is
// created and the alert row must appear (test/e2e.js --salesforce-fail). validate fails if it reaches a build that
// gets published.
export const SALESFORCE_FAIL_FIELD = "NeexistujiciPole__c";

const SALESFORCE = "n8n-nodes-base.salesforce";
const IF = "n8n-nodes-base.if";
const INTAKE_ID = "LeadIntake000001";

/** The IF condition: true only when the setting is the boolean true. `source` is an n8n expression. */
export const salesforceGateExpression = (source) => `={{ ${source}.config.${SALESFORCE_KEY} === true }}`;
const GATE = new RegExp(`^=\\{\\{ (.+)\\.config\\.${SALESFORCE_KEY} === true \\}\\}$`);

/**
 * The source of a Salesforce gate IF node, or null. A disabled IF passes its input to output 0, and one that
 * continues on error sends the item to output 0 when its expression fails, so neither counts as a gate.
 */
export function salesforceGateOf(node) {
  if (node?.type !== IF || node.disabled === true) return null;
  if (node.onError !== undefined && node.onError !== "stopWorkflow") return null;
  const conds = node.parameters?.conditions?.conditions;
  if (!Array.isArray(conds) || conds.length !== 1 || node.parameters.conditions.combinator !== "and") return null;
  const c = conds[0];
  if (c.operator?.type !== "boolean" || c.operator?.operation !== "true") return null;
  const m = GATE.exec(String(c.leftValue ?? ""));
  return m ? { source: m[1] } : null;
}

/**
 * The problems of one built workflow (an empty list when it is fine). `publicBuild`: server/workflows, which has no
 * Salesforce node at all until the owner decides otherwise (a deploy, and a privacy-notice change, need their yes).
 * - a Salesforce node in the public build;
 * - a Salesforce node reachable from a trigger without passing the true output of a Salesforce gate;
 * - in the intake, a Salesforce node without its error output (continueErrorOutput, wired to a node), so a Salesforce
 *   error would fail the run;
 * - a Salesforce node that retries (retryOnFail or maxTries): a create that timed out after Salesforce saved it would
 *   make a second Lead;
 * - a Salesforce node that signs in with anything but the "Salesforce (demo)" OAuth2 credential.
 */
export function salesforceProblems(wf, { publicBuild = false } = {}) {
  const nodes = new Map((wf.nodes ?? []).map((n) => [n.name, n]));
  const outs = (name) => (wf.connections?.[name]?.main ?? []).map((list) => (list ?? []).map((c) => c.node));
  const sf = [...nodes.values()].filter((n) => n.type === SALESFORCE);
  const problems = [];
  if (publicBuild) {
    for (const n of sf) problems.push(`${n.name}: a Salesforce node in the public build (it is local only until the owner says yes)`);
    return problems;
  }
  const triggers = [...nodes.values()].filter((n) => /trigger$/i.test(n.type) || n.type === "n8n-nodes-base.webhook" || n.type === "n8n-nodes-base.formTrigger").map((n) => n.name);
  const seen = new Set();
  const todo = [...triggers];
  while (todo.length) {
    const name = todo.pop();
    if (seen.has(name) || !nodes.has(name)) continue;
    seen.add(name);
    const all = outs(name);
    for (const list of salesforceGateOf(nodes.get(name)) ? all.slice(1) : all) todo.push(...list);
  }
  for (const n of sf) {
    if (seen.has(n.name)) problems.push(`${n.name}: Salesforce node reachable without a Salesforce gate (${SALESFORCE_KEY})`);
    if (wf.id === INTAKE_ID && (n.onError !== "continueErrorOutput" || !(outs(n.name)[1] ?? []).length)) {
      problems.push(`${n.name}: a Salesforce error would fail the run (needs onError continueErrorOutput and a node on its error output)`);
    }
    if (n.retryOnFail === true || n.maxTries !== undefined) problems.push(`${n.name}: retries (retryOnFail or maxTries); a create repeated after a timeout would make a second Lead`);
    const cred = n.credentials?.salesforceOAuth2Api;
    if (n.parameters?.authentication !== "oAuth2" || cred?.id !== SALESFORCE_CREDENTIAL.id || Object.keys(n.credentials ?? {}).length !== 1) {
      problems.push(`${n.name}: signs in with ${JSON.stringify(n.credentials ?? null)}, expected the OAuth2 credential ${SALESFORCE_CREDENTIAL.name} (${SALESFORCE_CREDENTIAL.id})`);
    }
  }
  return problems;
}
