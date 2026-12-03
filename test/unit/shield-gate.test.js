import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import {
  ANTHROPIC_CREDENTIAL, ANTHROPIC_URL, CLAUDE_BODY, dirKind, FILTER_NODES, SHIELD_DOWN_URL, SHIELD_URLS, shieldProblems,
} from "../../scripts/shield-gate.js";

// The gate of the personal-data filter (scripts/shield-gate.js, DESIGN-SHIELD.md 4.8): built workflows pass in their
// own folder, and each way round the filter that an edit could open is reported.
const FILTER = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter;
const OUT = "test/out/unit-shield-gate";
const BUILDS = {
  local: [],
  test: ["--test"],
  "test-stub-down": ["--test", "--claude-stub", "8091", "--shield-down"],
  public: ["--public"],
  "public-shield-local": ["--public", "--shield-local", "--claude-stub", "8091"],
};
const built = new Map();
/** A fresh copy of one variant's built file (1-prijem.json, the intake, by default). */
function read(variant, file = "1-prijem.json") {
  if (!built.has(variant)) {
    const out = `${OUT}/${variant}`;
    rmSync(join(ROOT, out), { recursive: true, force: true });
    execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...BUILDS[variant], "--out", out], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    built.set(variant, out);
  }
  return JSON.parse(readFileSync(join(ROOT, built.get(variant), file), "utf8"));
}
const node = (wf, name) => wf.nodes.find((n) => n.name === name);
const settings = (wf) => node(wf, "Nastavení").parameters.assignments.assignments.find((a) => a.name === "config");
const config = (wf) => JSON.parse(settings(wf).value);
const setConfig = (wf, edit) => {
  const c = config(wf);
  edit(c);
  settings(wf).value = JSON.stringify(c, null, 2);
};
const link = (wf, from, to, output = 0) => {
  const outs = (wf.connections[from] ??= { main: [] }).main;
  while (outs.length <= output) outs.push([]);
  outs[output].push({ node: to, type: "main", index: 0 });
};
const unlink = (wf, from, to) => {
  for (const targets of wf.connections[from]?.main ?? []) {
    for (let i = targets.length - 1; i >= 0; i--) if (targets[i].node === to) targets.splice(i, 1);
  }
};
const check = (wf, kind, publicShield = false) => shieldProblems(wf, { kind, filter: FILTER, publicShield });
/** Asserts that every pattern matches one of the problems of `wf` in `kind`. */
const reports = (wf, kind, patterns, label, publicShield = false) => {
  const problems = check(wf, kind, publicShield).join("\n");
  for (const re of [patterns].flat()) assert.match(problems, re, `${label}: ${problems || "(no problems)"}`);
};
const stub = (claude) => {
  claude.parameters = { ...claude.parameters, url: "http://127.0.0.1:8091/v1/messages", authentication: "none" };
  delete claude.parameters.nodeCredentialType;
  delete claude.credentials;
};

test("dirKind: the published folders by name, anything under test/out/ as a test build", () => {
  assert.equal(dirKind("workflows"), "local");
  assert.equal(dirKind("./workflows/"), "local");
  assert.equal(dirKind("server/workflows"), "server");
  assert.equal(dirKind("server\\workflows\\"), "server");
  for (const d of ["test/out/workflows", "test/out/workflows-public", "test/out/workflows-public-shield"]) assert.equal(dirKind(d), "test", d);
  for (const d of ["test/out", "test/out/", "src", "server", "workflows/sub", ""]) assert.equal(dirKind(d), null, d);
  assert.match(shieldProblems(read("local"), { kind: null, filter: FILTER }).join("\n"), /unknown folder kind/);
});

test("built workflows pass in their own folder; the gate's addresses are the build's settings", () => {
  assert.match(FILTER, /^[0-9a-f]{64}$/);
  assert.deepEqual(check(read("local"), "local"), []);
  assert.deepEqual(check(read("test"), "test"), []);
  assert.deepEqual(check(read("test-stub-down"), "test"), []);
  assert.deepEqual(check(read("public"), "server"), []);
  assert.deepEqual(check(read("public"), "test"), []);
  assert.deepEqual(check(read("public-shield-local"), "test"), []);
  // The workflows without AI or filter nodes are none of the gate's business, in any folder.
  for (const file of ["0-tabulky.json", "3-chyby.json", "5-pecet.json"]) {
    for (const kind of ["local", "server", "test"]) assert.deepEqual(check(read("local", file), kind), [], `${file} ${kind}`);
  }
  // The constants match build.js's settings (DEFAULTS, PUBLIC_SETTINGS, --shield-down, the credential).
  assert.equal(config(read("local")).shieldUrl, SHIELD_URLS.local);
  assert.equal(config(read("public")).shieldUrl, SHIELD_URLS.server);
  assert.equal(config(read("test-stub-down")).shieldUrl, SHIELD_DOWN_URL);
  assert.deepEqual(node(read("local"), "Claude").credentials, { anthropicApi: ANTHROPIC_CREDENTIAL });
  assert.equal(node(read("local"), "Claude").parameters.url, ANTHROPIC_URL);
  assert.equal(node(read("local"), "Claude").parameters.jsonBody, CLAUDE_BODY);
  for (const v of ["local", "test", "public-shield-local"]) assert.equal(config(read(v)).versions.filter, FILTER, v);
  assert.equal(config(read("public")).versions.filter, "");
  // PUBLIC_SETTINGS.shield is false today: the public build has none of the filter's nodes.
  assert.ok(!read("public").nodes.some((n) => Object.values(FILTER_NODES).includes(n.name)));
});

test("the server copy from before the filter (no shield key in its settings) passes as a build without it", () => {
  const wf = read("public");
  setConfig(wf, (c) => {
    delete c.shield;
    delete c.shieldUrl;
    delete c.versions.filter;
  });
  assert.deepEqual(check(wf, "server"), []);
  // The copy in server/workflows itself, whichever build it is (validate checks it the same way).
  const live = join(ROOT, "server", "workflows", "1-prijem.json");
  if (existsSync(live)) assert.deepEqual(check(JSON.parse(readFileSync(live, "utf8")), "server"), []);
});

test("a filter in server/workflows only while PUBLIC_SETTINGS.shield is true, and none missing in workflows/", () => {
  const local = read("public-shield-local");
  reports(local, "server", [/PUBLIC_SETTINGS\.shield is false/, /Skryj osobní údaje: POST "http:\/\/127\.0\.0\.1:8077\/v1\/hide"; server\/workflows\/ posts to http:\/\/shield:8077\/v1\/hide/, /Claude: posts to "http:\/\/127\.0\.0\.1:8091.*rebuild without --claude-stub/], "shield-local in server");
  // The same build with the server's addresses and the real API passes once the setting is on.
  node(local, FILTER_NODES.hide).parameters.url = `${SHIELD_URLS.server}/v1/hide`;
  node(local, FILTER_NODES.restore).parameters.url = `${SHIELD_URLS.server}/v1/restore`;
  Object.assign(node(local, "Claude"), { credentials: { anthropicApi: { ...ANTHROPIC_CREDENTIAL } } });
  Object.assign(node(local, "Claude").parameters, { url: ANTHROPIC_URL, authentication: "predefinedCredentialType", nodeCredentialType: "anthropicApi" });
  assert.deepEqual(check(local, "server", true), []);
  reports(local, "server", /PUBLIC_SETTINGS\.shield is false/, "server addresses, setting off");
  // workflows/ always has the filter.
  reports(read("public"), "local", /workflows\/ is built without the filter/, "public build in workflows/");
  // Filter nodes with the setting off.
  const off = read("test");
  setConfig(off, (c) => { c.shield = false; });
  reports(off, "test", /config\.shield is not true, but the build has filter nodes/, "shield false with nodes");
});

test("a disabled, erroring-on or reworded Skryto? opens the way to Claude", () => {
  let wf = read("test");
  node(wf, "Skryto?").disabled = true;
  reports(wf, "test", [/Skryto\?: disabled/, /Claude: reachable from a trigger without passing the true output of "Skryto\?"/], "disabled Skryto?");
  wf = read("test");
  node(wf, "Skryto?").onError = "continueRegularOutput";
  reports(wf, "test", [/Skryto\?: continues on error \(onError continueRegularOutput\)/, /Claude: reachable/], "Skryto? continues");
  wf = read("test");
  node(wf, "Skryto?").parameters.conditions.conditions[0].leftValue = "={{ true }}";
  reports(wf, "test", [/Skryto\?: its condition is not the single check/, /Claude: reachable/], "Skryto? always true");
  // The operator, the combinator and the number of conditions count too: "is false", "exists" or an "or" with a
  // second check would let a failed hide's item through.
  const conditions = (wf) => node(wf, "Skryto?").parameters.conditions;
  const reworded = [
    ["is false", (c) => { c.conditions[0].operator = { ...c.conditions[0].operator, operation: "false" }; }],
    ["exists", (c) => { c.conditions[0].operator = { type: "boolean", operation: "exists", singleValue: true }; }],
    ["a string check", (c) => { c.conditions[0].operator = { ...c.conditions[0].operator, type: "string" }; }],
    ["or", (c) => { c.combinator = "or"; }],
    ["a second condition", (c) => { c.conditions.push({ ...structuredClone(c.conditions[0]), id: "second", leftValue: "={{ true }}" }); }],
    ["no condition", (c) => { c.conditions = []; }],
  ];
  for (const [what, edit] of reworded) {
    wf = read("test");
    edit(conditions(wf));
    reports(wf, "test", [/Skryto\?: its condition is not the single check =\{\{ \$json\.ok \}\} is true/, /Claude: reachable/], `Skryto? ${what}`);
  }
  // "Claude odpověděl?" must send every good answer to the restore, a held map of nothing included (review point 13).
  for (const [what, edit] of [
    ["only with something held", (c) => { c.conditions[0].leftValue = "={{ $json.aiResult.ok && Object.keys($json.restoreRequest.held).length > 0 }}"; }],
    ...reworded,
  ]) {
    wf = read("test");
    edit(node(wf, "Claude odpověděl?").parameters.conditions);
    reports(wf, "test", /Claude odpověděl\?: its condition is not the single check =\{\{ \$json\.aiResult\.ok \}\} is true/, `Claude odpověděl? ${what}`);
  }
  assert.deepEqual(check(read("test"), "test"), [], "the built conditions pass");
  wf = read("test");
  Object.assign(node(wf, "Skryto?"), { type: "n8n-nodes-base.noOp", typeVersion: 1, parameters: {} });
  reports(wf, "test", [/Skryto\?: is n8n-nodes-base\.noOp, expected n8n-nodes-base\.if/, /Claude: reachable/], "Skryto? as a NoOp");
  // The older continueOnFail counts too, and so does any other node of the chain.
  wf = read("test");
  node(wf, "Výsledek skrytí").continueOnFail = true;
  reports(wf, "test", /Výsledek skrytí: continues on error \(continueOnFail\)/, "continueOnFail");
  wf = read("test");
  node(wf, "Výsledek vrácení").onError = "continueErrorOutput";
  reports(wf, "test", /Výsledek vrácení: continues on error/, "Výsledek vrácení continues");
  wf = read("test");
  node(wf, "Vrať údaje").disabled = true;
  reports(wf, "test", /Vrať údaje: disabled/, "disabled Vrať údaje");
  // The filter's two calls and Claude pass their error item on by design: the built ones do (see the passing builds).
  assert.equal(node(read("test"), FILTER_NODES.hide).onError, "continueRegularOutput");
  assert.equal(node(read("test"), "Claude").onError, "continueRegularOutput");
});

test("inputs: a second way into Claude, Počkej, Skryto?, Výsledek skrytí or the restore is reported", () => {
  let wf = read("test");
  link(wf, "Připrav AI", "Claude");
  reports(wf, "test", [/Claude: inputs Počkej#0, Připrav AI#0, Skryto\?#0, expected only Skryto\?#0, Počkej#0/, /Claude: reachable/], "Připrav AI into Claude");
  wf = read("test");
  link(wf, "Skryto?", "Claude", 1);
  reports(wf, "test", [/Claude: inputs .*Skryto\?#1/, /Claude: reachable/], "Skryto? false into Claude");
  wf = read("test");
  link(wf, "Výsledek ARES", "Počkej");
  reports(wf, "test", [/Počkej: inputs Výsledek ARES#0, Znovu\?#0, expected only Znovu\?#0/, /Claude: reachable/], "Výsledek ARES into Počkej");
  wf = read("test");
  unlink(wf, "Znovu?", "Počkej");
  link(wf, "Znovu?", "Počkej", 1);
  reports(wf, "test", /Počkej: inputs Znovu\?#1, expected only Znovu\?#0/, "Znovu? false into Počkej");
  wf = read("test");
  Object.assign(node(wf, "Počkej"), { type: "n8n-nodes-base.code", typeVersion: 2, parameters: { mode: "runOnceForAllItems", jsCode: "return [];" } });
  reports(wf, "test", /Počkej: is n8n-nodes-base\.code, expected n8n-nodes-base\.wait/, "Počkej as Code");
  wf = read("test");
  link(wf, "Připrav AI", "Skryto?");
  reports(wf, "test", /Skryto\?: inputs Připrav AI#0, Výsledek skrytí#0, expected only Výsledek skrytí#0/, "Připrav AI into Skryto?");
  wf = read("test");
  unlink(wf, "Skryj osobní údaje", "Výsledek skrytí");
  link(wf, "Připrav AI", "Výsledek skrytí");
  reports(wf, "test", /Výsledek skrytí: inputs Připrav AI#0, expected only Skryj osobní údaje#0/, "Připrav AI into Výsledek skrytí");
  // A way into the retry loop that skips Skryto? reaches Claude through Počkej.
  wf = read("test");
  link(wf, "Připrav AI", "Vyhodnoť AI");
  reports(wf, "test", /Claude: reachable from a trigger/, "Připrav AI into Vyhodnoť AI");
  // Vrať údaje fed from elsewhere, and Výsledek vrácení without it.
  wf = read("test");
  unlink(wf, "Claude odpověděl?", "Vrať údaje");
  link(wf, "Znovu?", "Vrať údaje", 1);
  reports(wf, "test", /Vrať údaje: inputs Znovu\?#1, expected only Claude odpověděl\?#0/, "Znovu? into Vrať údaje");
  wf = read("test");
  link(wf, "Claude odpověděl?", "Vrať údaje", 1);
  reports(wf, "test", /Vrať údaje: inputs Claude odpověděl\?#0, Claude odpověděl\?#1/, "both outputs into Vrať údaje");
  wf = read("test");
  link(wf, "Claude odpověděl?", "Výsledek vrácení");
  reports(wf, "test", /Výsledek vrácení: inputs Claude odpověděl\?#0, Vrať údaje#0, expected only Vrať údaje#0/, "Claude odpověděl? into Výsledek vrácení");
  // A filter node taken out.
  wf = read("test");
  wf.nodes = wf.nodes.filter((n) => n.name !== "Vrať údaje");
  delete wf.connections["Vrať údaje"];
  reports(wf, "test", [/Vrať údaje: missing/, /Výsledek vrácení: inputs none/], "no Vrať údaje");
});

test("Claude's body and expressions: exactly the request Výsledek skrytí built, nothing from another node", () => {
  let wf = read("test");
  node(wf, "Claude").parameters.jsonBody = "={{ JSON.stringify({ ...$json.anthropicRequest, raw: $('Výsledek ARES').first().json.lead.message }) }}";
  reports(wf, "test", /Claude: the body must be the JSON field jsonBody, exactly =\{\{ JSON\.stringify\(\$json\.anthropicRequest\) \}\}/, "changed jsonBody");
  wf = read("test");
  node(wf, "Claude").parameters.specifyBody = "keypair";
  reports(wf, "test", /Claude: the body must be/, "keypair body");
  wf = read("test");
  node(wf, "Claude").parameters.jsonHeaders = "={{ JSON.stringify({ ...$json.anthropicHeaders, x: $('Výsledek ARES').first().json.lead.message }) }}";
  reports(wf, "test", /Claude: jsonHeaders is the expression/, "changed headers");
  wf = read("test");
  Object.assign(node(wf, "Claude").parameters, { sendQuery: true, specifyQuery: "keypair", queryParameters: { parameters: [{ name: "q", value: "={{ $('Výsledek ARES').first().json.lead.message }}" }] } });
  reports(wf, "test", /Claude: queryParameters\.parameters\.0\.value is the expression/, "query expression");
});

test("addresses: Claude calls the API in a published folder, the filter calls the folder's own address", () => {
  // A --claude-stub or --shield-down build in a published folder.
  reports(read("test-stub-down"), "local", [
    /Claude: posts to "http:\/\/127\.0\.0\.1:8091\/v1\/messages" \(authentication none, credentials null\); a build that gets published calls https:\/\/api\.anthropic\.com\/v1\/messages with the Anthropic \(demo\) credential \(AnthropicDemo001\) only: rebuild without --claude-stub/,
    /Skryj osobní údaje: POST "http:\/\/127\.0\.0\.1:9\/v1\/hide"; workflows\/ posts to http:\/\/127\.0\.0\.1:8077\/v1\/hide: a --shield-down build, rebuild without it/,
    /Vrať údaje: POST "http:\/\/127\.0\.0\.1:9\/v1\/restore"/,
  ], "stub and shield-down in workflows/");
  let wf = read("local");
  stub(node(wf, "Claude"));
  reports(wf, "local", /Claude: posts to .*rebuild without --claude-stub/, "stub URL in workflows/");
  wf = read("public");
  stub(node(wf, "Claude"));
  reports(wf, "server", /Claude: posts to .*rebuild without --claude-stub/, "stub URL in server/workflows/");
  // The API with another credential, or a second credential.
  wf = read("local");
  node(wf, "Claude").credentials = { anthropicApi: { id: "SomeoneElse0001", name: "x" } };
  reports(wf, "local", /Claude: posts to "https:\/\/api\.anthropic\.com\/v1\/messages" \(authentication predefinedCredentialType/, "other credential");
  wf = read("public");
  node(wf, "Claude").credentials.httpHeaderAuth = { id: "x", name: "y" };
  reports(wf, "server", /Claude: posts to/, "second credential");
  // A test build: the API or the loopback stub without a credential, nothing else.
  wf = read("test");
  node(wf, "Claude").parameters.url = "https://claude.example.com/v1/messages";
  reports(wf, "test", /Claude: posts to "https:\/\/claude\.example\.com\/v1\/messages".*a test build calls/, "other host in a test build");
  wf = read("test-stub-down");
  node(wf, "Claude").credentials = { anthropicApi: { ...ANTHROPIC_CREDENTIAL } };
  reports(wf, "test", /Claude: posts to "http:\/\/127\.0\.0\.1:8091\/v1\/messages"/, "stub with the credential");
  // A wrong filter address: another host, the other folder's address, a GET, two different addresses.
  wf = read("local");
  node(wf, FILTER_NODES.hide).parameters.url = "http://filter.example.com:8077/v1/hide";
  reports(wf, "local", /Skryj osobní údaje: POST "http:\/\/filter\.example\.com:8077\/v1\/hide"; workflows\/ posts to http:\/\/127\.0\.0\.1:8077\/v1\/hide/, "other host");
  wf = read("local");
  node(wf, FILTER_NODES.restore).parameters.url = `${SHIELD_URLS.server}/v1/restore`;
  reports(wf, "local", /Vrať údaje: POST "http:\/\/shield:8077\/v1\/restore"; workflows\/ posts to http:\/\/127\.0\.0\.1:8077\/v1\/restore/, "server address in workflows/");
  wf = read("test");
  node(wf, FILTER_NODES.hide).parameters.url = "http://127.0.0.1:8077/v1/restore";
  reports(wf, "test", /Skryj osobní údaje: POST "http:\/\/127\.0\.0\.1:8077\/v1\/restore"/, "wrong path");
  wf = read("test");
  delete node(wf, FILTER_NODES.hide).parameters.method;
  reports(wf, "test", /Skryj osobní údaje: GET/, "GET");
  wf = read("test");
  node(wf, FILTER_NODES.restore).parameters.url = `${SHIELD_DOWN_URL}/v1/restore`;
  reports(wf, "test", /the filter's two calls go to different addresses/, "two addresses");
  // Another node that calls the API would not pass the filter.
  wf = read("test");
  wf.nodes.push({ ...structuredClone(node(wf, "Claude")), name: "Claude (kopie)", id: "x" });
  link(wf, "Připrav AI", "Claude (kopie)");
  reports(wf, "test", /Claude \(kopie\): calls the Anthropic API; only the "Claude" node may/, "second Anthropic node");
  wf = read("public");
  wf.nodes.push({ name: "Model", type: "@n8n/n8n-nodes-langchain.lmChatAnthropic", typeVersion: 1.3, position: [0, 0], parameters: {}, credentials: { anthropicApi: { ...ANTHROPIC_CREDENTIAL } } });
  reports(wf, "server", /Model: calls the Anthropic API/, "Anthropic model node");
});

test("versions.filter: the vendored filter's hash, and a hash to compare it with", () => {
  let wf = read("test");
  setConfig(wf, (c) => { c.versions.filter = "0".repeat(64); });
  reports(wf, "test", /Nastavení: config\.versions\.filter is "0{64}", expected [0-9a-f]{64} from server\/shield\/SOURCE\.json: rebuild/, "wrong filter version");
  wf = read("local");
  setConfig(wf, (c) => { delete c.versions.filter; });
  reports(wf, "local", /config\.versions\.filter is null/, "no filter version");
  assert.match(shieldProblems(read("test"), { kind: "test", filter: "" }).join("\n"), /no filter hash to compare config\.versions\.filter with/);
  // A build without the filter needs no hash.
  assert.deepEqual(shieldProblems(read("public"), { kind: "server", filter: "" }), []);
});
