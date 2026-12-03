// The measurement behind the portfolio's "Claude vs rules" numbers: every message of a labelled set goes through the
// running n8n's test webhook twice, once sorted by the fixed rules and once by Claude, and both answers are scored
// against the hand-checked labels. The local and test builds hide personal details before Claude (DESIGN-SHIELD.md
// section 5), so each Claude answer also records what the filter did (called, ok, the failure, the kinds and number
// of details hidden; never a value), and the report names the build's prompt and filter versions and the set.
//
// Free (no Claude call):
//   node test/eval/run.js --rules-only [--set pii] [--compare <earlier json>]
//                                            the rules only, on any test build loaded into the running n8n
//   node test/eval/run.js --rescore <file> [--compare <earlier json>]
//                                            score a saved run again (after labels change), no calls at all
//   node scripts/shield-probe.js [--set pii] the filter alone on the same messages, without n8n
//
// BILLED, only with the owner's OK: one Claude Haiku call per message, about $0.01 for the 40 messages and about
// $0.005 for the 20 of the PII set (5 Nov 2026: $0.0087 for the 40, without the filter's paragraph):
//   npm run shield                           the personal-data filter on 127.0.0.1:8077 (npm start also starts it)
//   node scripts/build.js --test --haiku     the test build with the public demo's model (claude-haiku-5-5)
//   node scripts/load.js --test              load it into the running n8n (npm start)
//   node test/eval/run.js [--set pii] [--compare <earlier json>]
//   npm run load                             afterwards: back to the normal build
//
// --set pii runs test/eval/messages-pii.json (made-up messages full of personal details) instead of
// test/eval/messages.json; its report also says which kinds of detail came back in Claude's summary and draft.
// --compare lists per message where Claude's category or priority changed against an earlier run of the same set,
// and whether the filter touched that message, hid nothing in it or failed on it (then the rules sorted it). The rules
// must not change (they never see the filter): a change exits 1, unless ARES answered differently for that message
// (ARES is called for real, and the rules raise a quote from a firm it finds), which the report names instead.
// A run writes test/out/eval-<time>.json (eval-pii-<time>.json for the PII set), never over an existing file, and the
// report test/out/eval-report.md and eval-report.json (eval-pii-report.*). --rescore writes only the report, so a
// saved run is never rewritten. The answers are the workflow's own (same prompt, filter, schema check, clean-up and
// rule fallback as the live form); ARES is called for real for the messages with an IČO (public, free).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE, ROOT } from "../../scripts/env.js";

// Claude Haiku 5.5, Anthropic's first-party price per million tokens for prompts under 100K tokens (checked 5 Nov 2026):
// $0.10 in, $0.50 out; thinking is billed as output. Cache reads are priced at a tenth of input.
export const PRICE = { model: "claude-haiku-5-5", input: 0.1, output: 0.5, cacheRead: 0.01 };

// The labelled sets --set picks. A saved run names its set; runs from before 9 Nov 2026 have none and used the default.
export const SETS = { default: "test/eval/messages.json", pii: "test/eval/messages-pii.json" };

// The filter's kinds (the keys of [sensitive.labels]) and the ones the restore puts back into Claude's summary
// (POLICY in server/shield/server.py, "restore"); every other kind keeps its stand-in there, and the reply draft never
// gets a value back. test/unit/eval.test.js holds both lists against server.py.
export const KINDS = ["account", "address", "birth_date", "birth_number", "card", "email", "health", "id_document", "income", "location", "name", "personal", "phone", "plate", "reference", "secret"];
export const RESTORED_KINDS = ["address", "email", "location", "name", "phone", "reference"];
export const KEPT_KINDS = KINDS.filter((k) => !RESTORED_KINDS.includes(k));

/** The command line as { rulesOnly, rescore, compare, set }; throws on anything else. */
export function parseArgs(argv) {
  const opts = { rulesOnly: false, rescore: null, compare: null, set: null };
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--rules-only") opts.rulesOnly = true;
    else if (arg === "--rescore" || arg === "--compare" || arg === "--set") {
      const value = argv[++at];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (opts.set !== null && !Object.hasOwn(SETS, opts.set)) throw new Error(`--set takes ${Object.keys(SETS).join(" or ")}`);
  if (opts.rescore !== null && opts.rulesOnly) throw new Error("--rescore makes no calls; leave out --rules-only");
  return opts;
}

/** A labelled set by its path under the repo: { path, messages }. */
export function loadSet(path) {
  if (!Object.values(SETS).includes(path)) throw new Error(`unknown set ${path} (known: ${Object.values(SETS).join(", ")})`);
  return { path, messages: JSON.parse(readFileSync(join(ROOT, path), "utf8")).messages };
}

/** A saved run (eval-<time>.json); refuses a report, which holds no answers to score. */
export function readRun(file) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (data && data.kind === "eval-report") throw new Error(`${file} is a report; pass the run it names (eval-<time>.json)`);
  if (!data || !Array.isArray(data.rows) || !data.rows.every((r) => r && typeof r.id === "string" && r.rules)) throw new Error(`${file} is not a saved eval run`);
  return data;
}

/**
 * The lead-test answer's `shield` (src/nodes/test-result.js), copied field by field so no value or text can ride
 * along; null when the answer has none (a build from before the filter).
 */
export function shieldOf(x) {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return null;
  return {
    called: x.called === true,
    ok: x.ok === true,
    reason: typeof x.reason === "string" && /^[a-z0-9_: ]{0,60}$/.test(x.reason) ? x.reason : "",
    kinds: Array.isArray(x.kinds) ? x.kinds.filter((k) => typeof k === "string" && /^[a-z_]{1,40}$/.test(k)) : [],
    count: Number.isInteger(x.count) ? x.count : 0,
    leftover: x.leftover === true,
    draftRemoved: Number.isInteger(x.draftRemoved) ? x.draftRemoved : 0,
  };
}

/** Lower case without diacritics, as the insurer's still_there rule (eval/sensitive_check.py) folds both sides. */
const fold = (text) => String(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

let LABELS = null;
/**
 * The vendored filter's stand-in labels as label -> kind ("jméno" -> "name"): the [sensitive.labels] tables of
 * lang/cs.toml and lang/en.toml in server/shield/vendor/assistant/, read once. test/e2e.js and
 * scripts/shield-probe.js use them too.
 */
export function standInLabels() {
  if (LABELS) return LABELS;
  const map = {};
  for (const lang of ["cs", "en"]) {
    const toml = readFileSync(join(ROOT, "server", "shield", "vendor", "assistant", "lang", `${lang}.toml`), "utf8").replace(/\r\n/g, "\n");
    const at = toml.indexOf("\n[sensitive.labels]\n");
    if (at < 0) throw new Error(`the vendored lang/${lang}.toml has no [sensitive.labels] table`);
    const rest = toml.slice(at + "\n[sensitive.labels]\n".length);
    const end = rest.search(/^\[/m);
    for (const m of (end < 0 ? rest : rest.slice(0, end)).matchAll(/^([a-z_]+)\s*=\s*"([^"]+)"/gm)) map[m[2].normalize("NFC")] = m[1];
  }
  LABELS = map;
  return map;
}

// A stand-in exactly as the filter writes it: "[label X]", the label 1 to 40 signs, the letters one capital 1 to 3 times.
const STANDIN_EXACT = /^\[([^\[\]\x00-\x1f\x7f]{1,40}) ([A-Z])\2{0,2}\]$/u;
// A stand-in as the filter writes it or as Claude may write it back (the shape check of src/logic/shield.js): one to
// four words of letters and the letters, one capital 1 to 3 times, in square brackets ("[jméno A]", "[Telefon B]",
// "[ date of birth C ]", an invented "[jméno Z]").
const STANDIN_LOOSE = /\[\s*(\p{L}[\p{L}\p{M}.'’-]*(?:\s+\p{L}[\p{L}\p{M}.'’-]*){0,3})\s+([A-Z])\2{0,2}\s*\]/gu;
const labelKey = (label) => label.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

/** The kind of a stand-in written exactly as the filter writes it ("[jméno A]" -> "name", "[email B]" -> "email"), or "". */
export function standInKind(token) {
  const m = STANDIN_EXACT.exec(String(token ?? "").normalize("NFC"));
  return m ? standInLabels()[m[1]] ?? "" : "";
}

/**
 * `text` with every stand-in of a label the filter uses (either language, any case, loose spacing) blanked. Only
 * those: a raw detail in square brackets ("[Lenka Pokusná]", "heslo [Modrin4Kocka]") or after a stray "[" stays
 * text, so the word rules below still see it.
 */
export function blankStandIns(text) {
  const known = new Set(Object.keys(standInLabels()).map(labelKey));
  return String(text ?? "").replace(STANDIN_LOOSE, (whole, label) => (known.has(labelKey(label)) ? " " : whole));
}

/**
 * The words and numbers of three signs or more from a detail that `text` still holds as whole words, stand-ins left
 * out: the insurer's still_there rule with Unicode word edges (as in test/unit/shield.test.js). A detail counts as
 * hidden when this is empty. scripts/shield-probe.js --set pii uses it too.
 */
export function detailWordsLeft(value, text) {
  const left = fold(blankStandIns(text));
  const parts = fold(value).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(parts)].filter((part) => new RegExp(`(?<![\\p{L}\\p{N}])${part}(?![\\p{L}\\p{N}])`, "u").test(left));
}

// Words that made-up details cannot avoid and Claude's own text holds anyway: the reserved example domains of every
// made-up e-mail address (example.com, .net, .org) and the street types of the English addresses ("your street
// address"). In Claude's summary and draft such a word says nothing about a detail. The filter's hidden text (the
// probe) still counts them, since a message holds a detail's words nowhere else (test/unit/eval.test.js).
export const COMMON_WORDS = ["example", "com", "net", "org", "street", "road", "lane"];

/**
 * The kinds, sorted and unique, of the details that Claude's `text` (summary or draft) still holds: a word of three
 * signs or more from the detail, other than COMMON_WORDS.
 */
export function kindsLeft(details, text) {
  return [...new Set(details.filter((d) => detailWordsLeft(d.value, text ?? "").some((w) => !COMMON_WORDS.includes(w))).map((d) => d.kind))].sort();
}

/**
 * The kinds, sorted and unique, the filter held a detail under: the kinds of the held stand-ins whose value holds a
 * word of three signs or more of the detail. Empty when no held value has one (a miss). A detail held under another
 * kind than its label (a GPS position held as an address) counts as hidden all the same, and this shows it.
 */
export function heldKinds(value, held) {
  return [...new Set(Object.entries(held ?? {}).filter(([, v]) => detailWordsLeft(value, v).length).map(([token]) => standInKind(token) || "?"))].sort();
}

async function ask(m, ai) {
  const body = { name: "Eval Test", email: `eval+${m.id}@example.com`, ico: m.ico, message: m.message, consent: true, ai };
  const t0 = Date.now();
  const res = await fetch(`${BASE}/webhook/lead-test`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const ms = Date.now() - t0;
  const j = await res.json().catch(() => ({}));
  if (res.status !== 200 || j.rejected) throw new Error(`${m.id}: HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
  const usage = j.ai?.usage?.allAttempts || j.ai?.usage || null;
  const answer = {
    category: j.triage?.category,
    priority: j.triage?.priority,
    language: j.triage?.language,
    source: j.source,
    reason: j.ai?.reason || "",
    model: j.ai?.model || "",
    ares: j.ares?.status,
    usage: usage && { input: usage.input ?? 0, output: usage.output ?? 0, cacheRead: usage.cacheRead ?? 0 },
    ms,
    shield: shieldOf(j.shield),
  };
  // A set with labelled details (the PII set): which kinds of them Claude's restored summary and draft still hold, as
  // kinds only. A rules answer quotes the raw message, so only Claude's own answer is checked.
  if (ai && Array.isArray(m.details) && j.source === "ai") {
    answer.details = { summary: kindsLeft(m.details, j.triage?.summary), draft: kindsLeft(m.details, j.triage?.reply_draft) };
  }
  return { answer, receipt: j.receipt && typeof j.receipt === "object" ? j.receipt : null };
}

/** config.versions of a built 1-prijem.json ("Nastavení"), or null. */
export function builtVersions(file) {
  try {
    const wf = JSON.parse(readFileSync(file, "utf8"));
    const node = wf.nodes.find((n) => n.name === "Nastavení");
    const config = node.parameters.assignments.assignments.find((a) => a.name === "config");
    const v = JSON.parse(config.value).versions;
    return v && typeof v === "object" ? { prompt: v.prompt ?? null, workflow: v.workflow ?? null, filter: v.filter ?? "" } : null;
  } catch {
    return null;
  }
}

/** The build folder (under the repo, "/" separated) whose 1-prijem.json carries this workflow version, with its versions. */
export function findBuild(workflow) {
  const dirs = ["workflows", "server/workflows"];
  const out = join(ROOT, "test", "out");
  if (existsSync(out)) for (const e of readdirSync(out, { withFileTypes: true })) if (e.isDirectory()) dirs.push(`test/out/${e.name}`);
  for (const dir of dirs) {
    const file = join(ROOT, dir, "1-prijem.json");
    if (!existsSync(file)) continue;
    const v = builtVersions(file);
    if (v && v.workflow === workflow) return { dir, ...v };
  }
  return null;
}

/**
 * The run's versions from the receipts the answers carry: the workflow version finds the loaded build on disk, which
 * gives the filter version (the answer does not carry it) and the prompt version a Claude call would send. `notes`
 * says what could not be settled.
 */
export function resolveVersions(workflows, prompts) {
  const notes = [];
  const workflow = workflows.length === 1 ? workflows[0] : null;
  if (!workflows.length) notes.push("no answer carried a receipt");
  if (workflows.length > 1) notes.push(`the answers name ${workflows.length} workflow versions, so the build changed during the run`);
  const build = workflow ? findBuild(workflow) : null;
  if (workflow && !build) notes.push("no 1-prijem.json under workflows/, server/workflows/ or test/out/ has this workflow version, so the filter version is unknown");
  if (prompts.length > 1) notes.push(`the Claude answers name ${prompts.length} prompt versions`);
  if (build && prompts.some((p) => p !== build.prompt)) notes.push(`a Claude answer names another prompt version than the build in ${build.dir}/`);
  return {
    prompt: prompts.length === 1 ? prompts[0] : build && !prompts.length ? build.prompt : null,
    // Sent: the prompt version comes from a receipt of a request that went to Claude, not only from the build.
    promptSent: prompts.length === 1,
    filter: build ? build.filter : null,
    workflow,
    build: build ? build.dir : null,
    notes,
  };
}

async function run(set, rulesOnly) {
  const rows = [];
  const workflows = new Set();
  const prompts = new Set();
  for (const m of set.messages) {
    const rules = await ask(m, false);
    const claude = rulesOnly ? null : await ask(m, true);
    for (const r of [rules, claude]) {
      if (typeof r?.receipt?.workflow === "string") workflows.add(r.receipt.workflow);
      if (r === claude && typeof r?.receipt?.prompt === "string" && r.receipt.prompt) prompts.add(r.receipt.prompt);
    }
    rows.push({ id: m.id, rules: rules.answer, claude: claude ? claude.answer : null });
    const c = claude ? claude.answer : null;
    const shown = c ? `${c.category}/${c.priority}/${c.language} ${c.source}${c.reason ? ` (${c.reason})` : ""} ${c.ms} ms  filter ${filterCell({ claude: c })}` : "-";
    console.log(`${m.id}  label ${m.label.category}/${m.label.priority}  rules ${rules.answer.category}/${rules.answer.priority}  claude ${shown}`);
  }
  const versions = resolveVersions([...workflows], [...prompts]);
  return { at: new Date().toISOString(), base: BASE, set: set.path, price: PRICE, versions, rows };
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)} %` : "-");
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};
const cost = (u) => (u ? (u.input * PRICE.input + u.output * PRICE.output + u.cacheRead * PRICE.cacheRead) / 1e6 : 0);
const ids = (rows) => (rows.length ? ` (${rows.map((r) => r.id ?? r).join(", ")})` : "");

export function score(data, set) {
  const byId = Object.fromEntries(set.messages.map((m) => [m.id, m]));
  const rows = data.rows.filter((r) => byId[r.id]);
  const n = rows.length;
  const s = { n, rules: { cat: 0, pri: 0, both: 0 }, claude: { cat: 0, pri: 0, both: 0, answered: 0, lang: 0 }, agree: { cat: 0, both: 0 }, perCategory: {} };
  const tokens = [];
  const times = [];
  for (const r of rows) {
    const L = byId[r.id].label;
    const pc = (s.perCategory[L.category] ||= { n: 0, rules: 0, claude: 0 });
    pc.n++;
    const rc = r.rules.category === L.category;
    const rp = r.rules.priority === L.priority;
    s.rules.cat += rc;
    s.rules.pri += rp;
    s.rules.both += rc && rp;
    pc.rules += rc;
    if (!r.claude) continue;
    const cc = r.claude.category === L.category;
    const cp = r.claude.priority === L.priority;
    s.claude.cat += cc;
    s.claude.pri += cp;
    s.claude.both += cc && cp;
    s.claude.lang += r.claude.language === L.language;
    s.claude.answered += r.claude.source === "ai";
    pc.claude += cc;
    s.agree.cat += r.claude.category === r.rules.category;
    s.agree.both += r.claude.category === r.rules.category && r.claude.priority === r.rules.priority;
    if (r.claude.usage) tokens.push(r.claude.usage);
    times.push(r.claude.ms);
  }
  const total = tokens.reduce((a, u) => a + cost(u), 0);
  s.cost = {
    calls: tokens.length,
    totalUsd: total,
    perMessageUsd: tokens.length ? total / tokens.length : 0,
    avgInput: tokens.length ? Math.round(tokens.reduce((a, u) => a + u.input, 0) / tokens.length) : 0,
    avgOutput: tokens.length ? Math.round(tokens.reduce((a, u) => a + u.output, 0) / tokens.length) : 0,
  };
  s.medianMs = median(times);
  return s;
}

/**
 * What the filter did in a run, from the Claude answers' shield fields: `changed` lists the messages it hid at least
 * one detail in (a message whose only change is a typed stand-in put in round brackets holds nothing and is not
 * counted; scripts/shield-probe.js shows those), `failed` the ones it failed on, `rulesCalled` the rules answers that
 * say the filter ran, which must never happen.
 */
export function filterSummary(rows) {
  const asked = rows.filter((r) => r.claude);
  const recorded = asked.filter((r) => r.claude.shield);
  const called = recorded.filter((r) => r.claude.shield.called);
  return {
    asked: asked.length,
    recorded: recorded.length,
    called: called.length,
    changed: called.filter((r) => r.claude.shield.count > 0).map((r) => r.id),
    failed: called.filter((r) => !r.claude.shield.ok).map((r) => ({ id: r.id, reason: r.claude.shield.reason })),
    rulesCalled: rows.filter((r) => r.rules.shield?.called).map((r) => r.id),
  };
}

/** The report's "filter" cell for one message: the kinds hidden, a failure, or why there is nothing to show. */
export function filterCell(row) {
  const s = row.claude?.shield;
  if (!row.claude) return "-";
  if (!s) return "";
  if (!s.called) return "not called";
  if (!s.ok && !s.count) return `failed: ${s.reason}`;
  const parts = [s.count ? s.kinds.join(", ") || `${s.count} held` : "none"];
  if (!s.ok) parts.push(s.reason);
  if (s.leftover) parts.push("stand-in left over");
  if (s.draftRemoved) parts.push(`${s.draftRemoved} out of the draft`);
  return parts.join("; ");
}

/** The lines that say what the filter did, for the report and the console. */
export function filterLines(f) {
  const lines = [];
  if (f.rulesCalled.length) lines.push(`**The rules path called the filter on ${f.rulesCalled.length}${ids(f.rulesCalled)}.** The rules never call it, so this is a bug.`);
  if (!f.asked) lines.push("Rules only: the rules never call the filter.");
  else if (!f.recorded) lines.push("The filter: not recorded in this run (a run from before the filter, 9 Nov 2026).");
  else if (!f.called) lines.push(`The filter was not called on any of the ${f.recorded} Claude runs (a build without it, or the AI step off).`);
  else {
    lines.push(`The filter changed ${f.changed.length} of ${f.called} messages${ids(f.changed) || " (none)"}.`);
    if (f.failed.length) lines.push(`It failed on ${f.failed.length}: ${f.failed.map((x) => `${x.id} (${x.reason})`).join(", ")}.`);
  }
  return lines;
}

/** For a set with labelled details: which Claude answers still hold a detail of a kept-back kind, or any in the draft. */
export function detailsSummary(rows) {
  const checked = rows.filter((r) => r.claude?.details);
  return {
    checked: checked.length,
    summaryKept: checked.filter((r) => r.claude.details.summary.some((k) => KEPT_KINDS.includes(k))).map((r) => r.id),
    draft: checked.filter((r) => r.claude.details.draft.length).map((r) => r.id),
  };
}

/**
 * Whether a Claude answer's shield field says the hide failed, so nothing went to Claude and the rules sorted the
 * message. A failed restore ("restore_failed: …") comes after Claude's answer and is not one.
 */
const hideFailed = (s) => !!s && s.called === true && s.ok !== true && !String(s.reason).startsWith("restore_failed");

/**
 * Per message, where Claude's category or priority changed against an earlier run of the same set, and what the
 * filter did with that message in this run: `touched` is true (it hid a detail), false (it hid none), "failed" (the
 * hide failed, so the rules sorted it) or null (not recorded). The rules are compared too: `rules` lists their changes
 * where ARES answered the same both times (they never see the filter, so those are a change of the rules or a bug),
 * `rulesAres` the ones where ARES answered differently (the rules raise a quote from a firm ARES finds to vysoká).
 */
export function compareRuns(data, earlier, set, file) {
  const byId = Object.fromEntries(set.messages.map((m) => [m.id, m]));
  const before = new Map(earlier.rows.map((r) => [r.id, r]));
  const rows = data.rows.filter((r) => byId[r.id] && before.has(r.id));
  const pick = (a) => ({ category: a.category, priority: a.priority, source: a.source });
  const differs = (a, b) => a.category !== b.category || a.priority !== b.priority;
  const aresOf = (a) => (typeof a?.ares === "string" ? a.ares : null);
  const rulesChanged = rows.filter((r) => differs(r.rules, before.get(r.id).rules)).map((r) => ({
    id: r.id,
    before: pick(before.get(r.id).rules),
    now: pick(r.rules),
    ares: { before: aresOf(before.get(r.id).rules), now: aresOf(r.rules) },
  }));
  // Only an ARES answer recorded on both sides, and different, explains a rules change.
  const aresMoved = (x) => x.ares.before !== null && x.ares.now !== null && x.ares.before !== x.ares.now;
  const out = {
    file,
    at: earlier.at ?? "",
    compared: rows.length,
    missing: data.rows.filter((r) => byId[r.id] && !before.has(r.id)).map((r) => r.id),
    rules: rulesChanged.filter((x) => !aresMoved(x)),
    rulesAres: rulesChanged.filter(aresMoved),
    claude: null,
    why: "",
  };
  const both = rows.filter((r) => r.claude && before.get(r.id).claude);
  if (!data.rows.some((r) => r.claude)) out.why = "this run has no Claude answers";
  else if (!earlier.rows.some((r) => r.claude)) out.why = "the earlier run has no Claude answers (a rules-only run)";
  else {
    const changed = both.filter((r) => differs(r.claude, before.get(r.id).claude)).map((r) => ({
      id: r.id,
      label: { category: byId[r.id].label.category, priority: byId[r.id].label.priority },
      before: pick(before.get(r.id).claude),
      now: pick(r.claude),
      filter: filterCell(r),
      touched: !r.claude.shield ? null : hideFailed(r.claude.shield) ? "failed" : r.claude.shield.count > 0,
    }));
    const subset = (keep) => ({ rows: data.rows.filter((r) => keep.has(r.id)) });
    const keep = new Set(both.map((r) => r.id));
    out.claude = {
      compared: both.length,
      changed,
      scoreBefore: score({ rows: earlier.rows.filter((r) => keep.has(r.id)) }, set).claude,
      scoreNow: score(subset(keep), set).claude,
      // The "Claude" answers the rules gave instead (the filter or Claude failed): they count in the scores as given.
      rulesBefore: both.filter((r) => before.get(r.id).claude.source !== "ai").map((r) => r.id),
      rulesNow: both.filter((r) => r.claude.source !== "ai").map((r) => r.id),
    };
  }
  return out;
}

/** The comparison as report lines. */
export function compareLines(c) {
  const lines = [`Against ${c.file} (run ${c.at}, ${c.compared} messages in both):`, ""];
  const aresMoved = c.rulesAres ?? [];
  if (c.rules.length) lines.push(`**The rules changed on ${c.rules.length}${ids(c.rules)}.** ARES gave no different answer there and the rules never see the filter, so that is a change of the rules or a bug.`);
  if (aresMoved.length) {
    const what = aresMoved.map((x) => `${x.id} (ARES answered ${x.ares.before} then, ${x.ares.now} now)`).join(", ");
    lines.push(`The rules changed on ${aresMoved.length} where ARES answered differently: ${what}. The rules raise a quote from a firm ARES finds to vysoká, so that change comes from ARES, not from the rules or the filter.`);
  }
  if (!c.rules.length && !aresMoved.length) lines.push(`Rules: the same category and priority on all ${c.compared} messages.`);
  if (!c.claude) lines.push(`Claude: nothing to compare, ${c.why}.`);
  else {
    const ch = c.claude.changed;
    const failed = ch.filter((x) => x.touched === "failed");
    // Claude gave no usable answer although the hide worked (or was not recorded): the rules sorted those too.
    const noAnswer = ch.filter((x) => x.touched !== "failed" && x.now.source !== "ai");
    const answered = ch.filter((x) => x.touched !== "failed" && x.now.source === "ai");
    const touched = answered.filter((x) => x.touched === true);
    const untouched = answered.filter((x) => x.touched === false);
    const unknown = answered.filter((x) => x.touched === null);
    const split = [
      touched.length ? `the filter touched ${touched.length}${ids(touched)}` : "",
      untouched.length ? `not ${untouched.length}${ids(untouched)}` : "",
      unknown.length ? `not recorded for ${unknown.length}${ids(unknown)}` : "",
      failed.length ? `the filter failed on ${failed.length}${ids(failed)}, so the rules sorted them` : "",
      noAnswer.length ? `Claude gave no usable answer on ${noAnswer.length}${ids(noAnswer)}, so the rules sorted them` : "",
    ].filter(Boolean);
    lines.push(`Claude: category or priority changed on ${ch.length} of ${c.claude.compared} messages${split.length ? `; ${split.join(", ")}` : ""}.`);
    const b = c.claude.scoreBefore;
    const a = c.claude.scoreNow;
    const n = c.claude.compared;
    lines.push(`Claude against the labels on those ${n}: category ${b.cat}/${n} before, ${a.cat}/${n} now; priority ${b.pri}/${n} before, ${a.pri}/${n} now; both ${b.both}/${n} before, ${a.both}/${n} now.`);
    const rulesBefore = c.claude.rulesBefore ?? [];
    const rulesNow = c.claude.rulesNow ?? [];
    if (rulesBefore.length || rulesNow.length) {
      lines.push(`Those scores count the rules' answer where Claude's path fell back to the rules: ${rulesNow.length} now${ids(rulesNow)}, ${rulesBefore.length} before${ids(rulesBefore)}.`);
    }
    if (ch.length) {
      const cell = (x) => `${x.category} / ${x.priority}${x.source !== "ai" ? " (rules)" : ""}`;
      lines.push("", "| id | label | before | now | filter (this run) |", "|---|---|---|---|---|");
      for (const x of ch) lines.push(`| ${x.id} | ${x.label.category} / ${x.label.priority} | ${cell(x.before)} | ${cell(x.now)} | ${x.filter || "not recorded"} |`);
    }
  }
  if (c.missing.length) lines.push("", `Not in the earlier run: ${c.missing.join(", ")}.`);
  return lines;
}

function versionsLine(v) {
  if (!v) return "Prompt and filter versions: not recorded (a run from before the filter, 9 Nov 2026).";
  const filter = v.filter === null ? "unknown" : v.filter === "" ? "none (a build without the filter)" : v.filter;
  const prompt = v.prompt === null ? "unknown" : `${v.prompt}${v.promptSent ? "" : " (the build's; no request reached Claude)"}`;
  const note = v.notes.length ? ` Note: ${v.notes.join("; ")}.` : "";
  return `Prompt version ${prompt}, filter version ${filter}, workflow ${v.workflow ?? "unknown"}${v.build ? ` (build ${v.build}/)` : ""}.${note}`;
}

function report(data, s, set, extra) {
  const byId = Object.fromEntries(set.messages.map((m) => [m.id, m]));
  const mark = (x, want) => (x === want ? x : `**${x}**`);
  // A --rules-only run has no Claude column to score.
  const C = data.rows.some((r) => r.claude) ? (k, v) => `${v}/${s.n} (${pct(v, s.n)})` : () => "-";
  const withDetails = set.messages.some((m) => Array.isArray(m.details));
  // The filter column only for a run that recorded it (Claude answers from 9 Nov 2026 on); older runs keep their table.
  const withFilter = data.rows.some((r) => r.claude?.shield);
  const model = data.rows.find((r) => r.claude?.model)?.claude.model || (data.rows.some((r) => r.claude) ? "(no Claude answer)" : "(rules only)");
  const d = extra.details;
  const lines = [
    `# Claude vs rules on ${s.n} test messages${withDetails ? " with personal details" : ""}`,
    "",
    `Run ${data.at} against ${data.base}. Model: ${model}. Labels: ${set.path}.`,
    versionsLine(data.versions),
    ...extra.filterLines,
    ...(d && d.checked
      ? [`Claude's answer still holds a detail of a kind the restore keeps out of the summary (${KEPT_KINDS.join(", ")}) in ${d.summaryKept.length} of ${d.checked}${ids(d.summaryKept)}, and a detail in the reply draft in ${d.draft.length}${ids(d.draft)}. A detail counts when a word of three signs or more from it is in the text, so a detail the filter missed counts too (node scripts/shield-probe.js --set pii).`]
      : []),
    "",
    "| | Rules | Claude |",
    "|---|---|---|",
    `| Category matches the label | ${s.rules.cat}/${s.n} (${pct(s.rules.cat, s.n)}) | ${C("cat", s.claude.cat)} |`,
    `| Priority matches the label | ${s.rules.pri}/${s.n} (${pct(s.rules.pri, s.n)}) | ${C("pri", s.claude.pri)} |`,
    `| Both match | ${s.rules.both}/${s.n} (${pct(s.rules.both, s.n)}) | ${C("both", s.claude.both)} |`,
    "",
    ...(s.cost.calls || s.claude.answered
      ? [
          `Claude and the rules pick the same category for ${s.agree.cat}/${s.n} (${pct(s.agree.cat, s.n)}), the same category and priority for ${s.agree.both}/${s.n}.`,
          `Claude answered ${s.claude.answered}/${s.n} itself (the rest fell back to the rules); language right ${s.claude.lang}/${s.n}.`,
          `Cost: ${s.cost.calls} calls, $${s.cost.totalUsd.toFixed(4)} in all, $${s.cost.perMessageUsd.toFixed(5)} per message (average ${s.cost.avgInput} tokens in, ${s.cost.avgOutput} out, at $${PRICE.input} / $${PRICE.output} per million). Median time per Claude run: ${(s.medianMs / 1000).toFixed(1)} s (the whole workflow, ARES included).`,
        ]
      : ["Rules only: no Claude calls in this run."]),
    ...(extra.compare ? ["", ...compareLines(extra.compare)] : []),
    "",
    "Per category (category right):",
    "",
    "| Label | Messages | Rules | Claude |",
    "|---|---|---|---|",
    ...Object.entries(s.perCategory).map(([k, v]) => `| ${k} | ${v.n} | ${v.rules} | ${v.claude} |`),
    "",
    `Every message (bold = differs from the label${withFilter ? "; filter = the kinds of detail it hid before Claude" : ""}):`,
    "",
    `| id | message | label | rules | Claude |${withFilter ? " filter |" : ""}${withDetails ? " details | in Claude's summary | in the draft |" : ""} note |`,
    `|---|---|---|---|---|${withFilter ? "---|" : ""}${withDetails ? "---|---|---|" : ""}---|`,
    ...data.rows.filter((r) => byId[r.id]).map((r) => {
      const m = byId[r.id];
      const L = m.label;
      const rr = `${mark(r.rules.category, L.category)} / ${mark(r.rules.priority, L.priority)}`;
      const cr = r.claude ? `${mark(r.claude.category, L.category)} / ${mark(r.claude.priority, L.priority)}${r.claude.source !== "ai" ? ` (rules: ${r.claude.reason})` : ""}` : "-";
      const det = withDetails
        ? ` ${[...new Set((m.details ?? []).map((x) => x.kind))].sort().join(", ")} | ${r.claude?.details ? r.claude.details.summary.join(", ") || "none" : "-"} | ${r.claude?.details ? r.claude.details.draft.join(", ") || "none" : "-"} |`
        : "";
      return `| ${r.id} | ${m.message.replace(/\|/g, "/")} | ${L.category} / ${L.priority} | ${rr} | ${cr} |${withFilter ? ` ${filterCell(r)} |` : ""}${det} ${m.note || ""} |`;
    }),
    "",
  ];
  return lines.join("\n");
}

/** The report as JSON: the score, the versions, what the filter did, the comparison, and one short row per message. */
function reportJson(data, s, set, extra, from) {
  return {
    kind: "eval-report",
    from,
    at: data.at,
    base: data.base,
    set: set.path,
    versions: data.versions ?? null,
    ...s,
    filter: extra.filter,
    ...(extra.details ? { details: extra.details } : {}),
    ...(extra.compare ? { compare: extra.compare } : {}),
    rows: data.rows.map((r) => ({
      id: r.id,
      rules: { category: r.rules.category, priority: r.rules.priority },
      claude: r.claude ? { category: r.claude.category, priority: r.claude.priority, source: r.claude.source, reason: r.claude.reason } : null,
      filter: r.claude?.shield ? { kinds: r.claude.shield.kinds, count: r.claude.shield.count, ok: r.claude.shield.ok, reason: r.claude.shield.reason } : null,
      ...(r.claude?.details ? { details: r.claude.details } : {}),
    })),
  };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`run.js: ${err.message}`);
    process.exit(2);
  }
  const OUT = join(ROOT, "test", "out");
  mkdirSync(OUT, { recursive: true });
  let data = null;
  let setPath = SETS[opts.set ?? "default"];
  try {
    if (opts.rescore) {
      data = readRun(opts.rescore);
      // A saved run names its set; one from before 9 Nov 2026 has none and used the default set.
      const saved = data.set ?? SETS.default;
      if (opts.set !== null && SETS[opts.set] !== saved) throw new Error(`${opts.rescore} is a run of ${saved}, not of ${SETS[opts.set]}`);
      setPath = saved;
    }
  } catch (err) {
    console.error(`run.js: ${err.message}`);
    process.exit(2);
  }
  const set = loadSet(setPath);
  let earlier = null;
  if (opts.compare) {
    try {
      earlier = readRun(opts.compare);
      if ((earlier.set ?? SETS.default) !== set.path) throw new Error(`${opts.compare} is a run of ${earlier.set ?? SETS.default}; --compare takes a run of ${set.path}`);
    } catch (err) {
      console.error(`run.js: ${err.message}`);
      process.exit(2);
    }
  }
  const prefix = set.path === SETS.default ? "eval" : "eval-pii";
  let from = opts.rescore;
  if (!data) {
    data = await run(set, opts.rulesOnly);
    from = `test/out/${prefix}-${data.at.replace(/[:.]/g, "-")}.json`;
    // "wx": a run never replaces a saved one.
    writeFileSync(join(ROOT, from), JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  }
  const s = score(data, set);
  const filter = filterSummary(data.rows);
  const withDetails = set.messages.some((m) => Array.isArray(m.details));
  const extra = {
    filter,
    filterLines: filterLines(filter),
    details: withDetails ? detailsSummary(data.rows) : null,
    compare: earlier ? compareRuns(data, earlier, set, opts.compare.replace(/\\/g, "/")) : null,
  };
  const name = `${prefix}-report`;
  writeFileSync(join(OUT, `${name}.md`), report(data, s, set, extra));
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(reportJson(data, s, set, extra, from), null, 2) + "\n");
  console.log(JSON.stringify({ set: set.path, versions: data.versions ?? null, ...s, filter }, null, 2));
  for (const line of [versionsLine(data.versions), ...extra.filterLines]) console.log(line);
  if (extra.compare) console.log(compareLines(extra.compare).join("\n"));
  console.log(`report: test/out/${name}.md and ${name}.json${opts.rescore ? "" : `, raw: ${from}`}`);
  if (filter.rulesCalled.length || (extra.compare && extra.compare.rules.length)) process.exitCode = 1;
}

// Run only as a script: test/unit/eval.test.js and scripts/shield-probe.js import the helpers above.
const self = fileURLToPath(import.meta.url);
const started = process.argv[1] ? resolve(process.argv[1]) : "";
if (process.platform === "win32" ? started.toLowerCase() === self.toLowerCase() : started === self) await main();
