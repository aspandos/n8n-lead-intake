import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { detectLanguage } from "../../src/logic/triage-rules.js";
import {
  COMMON_WORDS, KEPT_KINDS, KINDS, RESTORED_KINDS, SETS, blankStandIns, compareLines, compareRuns, detailWordsLeft, detailsSummary,
  filterCell, filterLines, filterSummary, heldKinds, kindsLeft, loadSet, parseArgs, readRun, resolveVersions, score, shieldOf,
  standInKind, standInLabels,
} from "../eval/run.js";

// The eval harness (test/eval/run.js, DESIGN-SHIELD.md section 5) and its PII set, offline: no n8n and no Claude call.
// The billed run itself is never started here.
const PII = loadSet(SETS.pii);
const DEFAULT = loadSet(SETS.default);
const fold = (text) => String(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const words = (text) => [...new Set(fold(text).match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
const hasWord = (text, word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "u").test(fold(text));
const noShield = { called: false, ok: false, reason: "", kinds: [], count: 0, leftover: false, draftRemoved: 0 };

test("the PII set: 16 to 20 made-up messages, labelled like messages.json, with ids of their own", () => {
  const raw = JSON.parse(readFileSync(join(ROOT, SETS.pii), "utf8"));
  assert.match(raw.about, /made up/);
  assert.ok(PII.messages.length >= 16 && PII.messages.length <= 20, `${PII.messages.length} messages`);
  const ids = PII.messages.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(!DEFAULT.messages.some((m) => m.id === id), `${id} is also in messages.json`);
  const langs = new Set();
  for (const m of PII.messages) {
    assert.ok(["poptavka", "reklamace", "dotaz", "spam"].includes(m.label.category), m.id);
    assert.ok(["vysoka", "stredni", "nizka"].includes(m.label.priority), m.id);
    assert.ok(["cs", "en"].includes(m.label.language), m.id);
    // The workflow hides in the language detectLanguage() picks ("en", else "cs"); the label must agree, or the
    // probe would measure the filter in the wrong language.
    assert.equal(detectLanguage(m.message) === "en", m.label.language === "en", `${m.id}: detectLanguage gives ${detectLanguage(m.message)}`);
    // The definitions: every complaint and all spam have a fixed priority.
    if (m.label.category === "reklamace") assert.equal(m.label.priority, "vysoka", m.id);
    if (m.label.category === "spam") assert.equal(m.label.priority, "nizka", m.id);
    assert.equal(typeof m.ico, "string");
    langs.add(m.label.language);
  }
  assert.deepEqual([...langs].sort(), ["cs", "en"]);
  assert.deepEqual([...new Set(PII.messages.map((m) => m.label.category))].sort(), ["dotaz", "poptavka", "reklamace", "spam"]);
});

test("the PII set's details: as typed, of the filter's kinds, every kind covered, and countable on their own", () => {
  const kinds = new Set();
  for (const m of PII.messages) {
    assert.ok(Array.isArray(m.details) && m.details.length, m.id);
    let rest = m.message;
    const owner = new Map();
    for (const d of m.details) {
      assert.ok(KINDS.includes(d.kind), `${m.id}: ${d.kind}`);
      assert.ok(m.message.includes(d.value), `${m.id}: a ${d.kind} detail is not in the message as typed`);
      assert.ok(words(d.value).length, `${m.id}: a ${d.kind} detail has no word of three signs`);
      kinds.add(d.kind);
      rest = rest.split(d.value).join(" ");
      // A word shared by two details would let one detail's miss count against the other.
      for (const w of words(d.value)) {
        assert.ok(!owner.has(w), `${m.id}: "${w}" is in two details`);
        owner.set(w, d.kind);
      }
    }
    // A detail word elsewhere in the message would count as a miss even when the filter hid the detail.
    for (const w of owner.keys()) assert.ok(!hasWord(rest, w), `${m.id}: "${w}" also stands outside its detail`);
  }
  assert.deepEqual([...kinds].sort(), KINDS);
});

const BLIND_SETS = [["messages-blind.json", "blind"], ["messages-blind-2.json", "blind2"], ["messages-blind-3.json", "blind3"], ["messages-blind-4.json", "blind4"], ["messages-blind-5.json", "blind5"]];
for (const [file, option] of BLIND_SETS) test(`the blind set ${file} (scripts/shield-probe.js --set ${option}): 30 made-up messages, details as typed and countable on their own, keep words apart`, () => {
  const raw = JSON.parse(readFileSync(join(ROOT, "test", "eval", file), "utf8"));
  assert.match(raw.about, /made up/);
  assert.equal(raw.messages.length, 30);
  const ids = raw.messages.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  const others = BLIND_SETS.map(([f]) => f).filter((f) => f !== file).flatMap((f) => JSON.parse(readFileSync(join(ROOT, "test", "eval", f), "utf8")).messages);
  const kinds = new Set();
  for (const m of raw.messages) {
    assert.ok(![...PII.messages, ...DEFAULT.messages, ...others].some((p) => p.id === m.id), `${m.id} is also in another set`);
    // The probe hides in the language detectLanguage() picks; an English or Czech label must agree with it.
    if (m.label.language === "en") assert.equal(detectLanguage(m.message), "en", m.id);
    if (m.label.language === "cs") assert.notEqual(detectLanguage(m.message), "en", m.id);
    assert.ok(Array.isArray(m.details) && m.details.length, m.id);
    let rest = m.message;
    const owner = new Map();
    for (const d of m.details) {
      assert.ok(KINDS.includes(d.kind), `${m.id}: ${d.kind}`);
      assert.ok(m.message.includes(d.value), `${m.id}: a ${d.kind} detail is not in the message as typed`);
      assert.ok(words(d.value).length, `${m.id}: a ${d.kind} detail has no word of three signs`);
      kinds.add(d.kind);
      rest = rest.split(d.value).join(" ");
      for (const w of words(d.value)) {
        assert.ok(!owner.has(w), `${m.id}: "${w}" is in two details`);
        owner.set(w, d.kind);
      }
    }
    for (const w of owner.keys()) assert.ok(!hasWord(rest, w), `${m.id}: "${w}" also stands outside its detail`);
    // A keep word sharing a word with a detail would count the detail's stand-in as over-hiding.
    assert.ok(Array.isArray(m.keep), m.id);
    for (const k of m.keep) {
      assert.ok(m.message.includes(k), `${m.id}: a keep word is not in the message as typed`);
      for (const w of words(k)) assert.ok(!owner.has(w), `${m.id}: a keep word shares "${w}" with a detail`);
    }
  }
  assert.deepEqual([...kinds].sort(), KINDS);
});

test("every order number in the PII set is a labelled reference detail", () => {
  let seen = 0;
  for (const m of PII.messages) {
    for (const [, number] of m.message.matchAll(/\b(?:objednávk[ay]|order)\s+(?:č\.\s*)?(\d[\d-]{2,}\d)/giu)) {
      seen++;
      assert.ok(m.details.some((d) => d.kind === "reference" && d.value === number), `${m.id}: the order number ${number} is not labelled`);
    }
  }
  assert.ok(seen >= 4, `${seen} order numbers found`);
});

test("the kinds and the restore policy match the filter's labels and server.py's POLICY table", () => {
  for (const lang of ["cs", "en"]) {
    const toml = readFileSync(join(ROOT, "server", "shield", "vendor", "assistant", "lang", `${lang}.toml`), "utf8");
    const block = toml.split("[sensitive.labels]")[1].split(/\n\[/)[0];
    assert.deepEqual([...block.matchAll(/^([a-z_]+) = /gm)].map((x) => x[1]).sort(), KINDS, lang);
  }
  const server = readFileSync(join(ROOT, "server", "shield", "server.py"), "utf8");
  const policy = [...server.split("POLICY = {")[1].split("\n}")[0].matchAll(/"([a-z_]+)": \("(restore|keep)", "marker"\)/g)];
  assert.deepEqual(policy.map((x) => x[1]).sort(), KINDS);
  assert.deepEqual(policy.filter((x) => x[2] === "restore").map((x) => x[1]).sort(), RESTORED_KINDS);
  assert.deepEqual(KEPT_KINDS, KINDS.filter((k) => !RESTORED_KINDS.includes(k)));
});

test("the command line: the free and the billed forms parse, anything else is refused", () => {
  assert.deepEqual(parseArgs([]), { rulesOnly: false, rescore: null, compare: null, set: null });
  assert.deepEqual(parseArgs(["--set", "pii", "--compare", "a.json"]), { rulesOnly: false, rescore: null, compare: "a.json", set: "pii" });
  assert.deepEqual(parseArgs(["--rescore", "a.json", "--compare", "b.json"]), { rulesOnly: false, rescore: "a.json", compare: "b.json", set: null });
  assert.equal(parseArgs(["--rules-only"]).rulesOnly, true);
  assert.throws(() => parseArgs(["--set", "toString"]), /--set takes/);
  assert.throws(() => parseArgs(["--set"]), /needs a value/);
  assert.throws(() => parseArgs(["--compare", "--rules-only"]), /needs a value/);
  assert.throws(() => parseArgs(["--rescore", "a.json", "--rules-only"]), /makes no calls/);
  assert.throws(() => parseArgs(["--ai"]), /unknown argument/);
  // The script itself stops before any call or file write on a bad command line.
  const bad = spawnSync(process.execPath, [join(ROOT, "test", "eval", "run.js"), "--bogus"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown argument --bogus/);
});

test("detailWordsLeft: the still_there rule, folded, whole words, stand-ins left out", () => {
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "Jmenuji se [jméno A]."), []);
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "Píše paní POKUSNA."), ["pokusna"]);
  assert.deepEqual(detailWordsLeft("Zkušební 12, 120 00 Praha 2", "adresa je [adresa A], [adresa B] 2"), []);
  assert.deepEqual(detailWordsLeft("Zkušební 12, 120 00 Praha 2", "adresa je [adresa A], Praha 2"), ["praha"]);
  // Whole words only: a longer word that holds the detail is no leak, a word of two signs never counts.
  assert.deepEqual(detailWordsLeft("Novák", "Novákovi"), []);
  assert.deepEqual(detailWordsLeft("3. 4. 1956", "nar. 3. 4. [datum narození B]"), []);
  assert.deepEqual(kindsLeft([{ kind: "name", value: "Eva Modelová" }, { kind: "account", value: "123456789/0100" }], "Eva, účet 123456789/0100"), ["account", "name"]);
  assert.deepEqual(kindsLeft([{ kind: "name", value: "Eva Modelová" }], undefined), []);
});

test("only stand-ins of the filter's labels are left out: a raw detail in square brackets still counts", () => {
  // Loose, capitalised, other-language and invented stand-ins of a known label are blanked.
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "uvádí [ Jméno A ], [name B] a [jméno Z]"), []);
  assert.equal(blankStandIns("[ID document A] a [zdravotní údaj BB]").trim(), "a");
  // Anything else in brackets is text: a raw detail, a stray "[", a shape with a label the filter never uses.
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "Píše [Lenka Pokusná]."), ["lenka", "pokusna"]);
  assert.deepEqual(detailWordsLeft("Qorvin!Tal77", "heslo [Qorvin!Tal77]"), ["qorvin", "tal77"]);
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "Hi :-[ I am Lenka Pokusná, see [jméno A]."), ["lenka", "pokusna"]);
  assert.deepEqual(detailWordsLeft("Lenka Pokusná", "[Lenka Pokusná A]"), ["lenka", "pokusna"]);
  assert.deepEqual(kindsLeft([{ kind: "secret", value: "Sklo2026!x" }], "zadejte [Sklo2026!x]"), ["secret"]);
  assert.equal(standInKind("[jméno A]"), "name");
  assert.equal(standInKind("[ID document C]"), "id_document");
  assert.equal(standInKind("[Jméno A]"), "", "the exact form only");
  assert.deepEqual([...new Set(Object.values(standInLabels()))].sort(), KINDS);
});

test("plain replies hold no detail of the PII set: Claude's text is checked without the words every made-up detail shares", () => {
  // Replies and summaries a person could write to these messages without any personal detail in them.
  const plain = [
    "Dobrý den, děkujeme za Vaši zprávu. Naše obchodní oddělení Vám zašle nabídku na trofeje i fakturu na firmu. Prosíme o upřesnění termínu a počtu kusů.",
    "Dobrý den, děkujeme za objednávku. Nákup si můžete vyzvednout v dílně, nebo Vám zboží doručíme domů. Vrácení peněz za prasklou karafu vyřídíme převodem.",
    "Odesílatel žádá o vrácení peněz za dvakrát strženou platbu a o opravu skleněné stříšky.",
    "Hello, thank you for your message. For example, we can send you a sample of the frosted glass and a quote for the shelf. Please confirm your street address and the best time to deliver to your home.",
    "Hello, thank you for your order. Our glass team will check the broken wine glasses and refund the payment. Could you tell us the order number and whether you prefer a replacement? We will reach you by email.",
    "Hello, the cleaning spray is safe to use around children. You can reset the account password on the login page; we never ask for a password or card details by email or phone.",
  ];
  for (const m of PII.messages) for (const text of plain) assert.deepEqual(kindsLeft(m.details, text), [], `${m.id}: "${text.slice(0, 40)}…"`);
  // The left-out words are the example domains and the street types, nothing a detail holds on its own.
  for (const m of PII.messages) for (const d of m.details) assert.ok(words(d.value).some((w) => !COMMON_WORDS.includes(w)), `${m.id}: a ${d.kind} detail of common words only`);
  // A detail word that is there still counts, a common one beside it or not.
  assert.deepEqual(kindsLeft([{ kind: "email", value: "pv.trf481@example.com" }], "napište na trf481@example.com"), ["email"]);
  assert.deepEqual(kindsLeft([{ kind: "address", value: "22 Quillmoor Lane, Testbury TB2 9ZZ" }], "deliver to Quillmoor Lane"), ["address"]);
});

test("heldKinds: the kinds the filter held a detail under, so one held as another kind shows", () => {
  const held = { "[address A]": "address, the GPS location is 49.5938, 17.2509", "[phone B]": "+420 608 555 111", "[number C]": "4471" };
  assert.deepEqual(heldKinds("49.5938, 17.2509", held), ["address"]);
  assert.deepEqual(heldKinds("+420 608 555 111", held), ["phone"]);
  assert.deepEqual(heldKinds("Robert Sampler", held), [], "a miss");
  assert.deepEqual(heldKinds("Zkušební 12, 120 00 Praha 2", { "[adresa A]": "Zkušební 12, 120 00", "[adresa B]": "Praha" }), ["address"]);
});

test("shieldOf copies the lead-test answer's shield field by field, so no value or text rides along", () => {
  const s = shieldOf({ called: true, ok: true, reason: "", kinds: ["name", "Jan Novák", 3], count: 2, held: { "[jméno A]": "Jan Novák" }, text: "raw" });
  assert.deepEqual(s, { called: true, ok: true, reason: "", kinds: ["name"], count: 2, leftover: false, draftRemoved: 0 });
  assert.equal(shieldOf({ reason: "filter_down: Jan Novák <x>" }).reason, "");
  assert.equal(shieldOf(undefined), null);
  assert.equal(shieldOf([1]), null);
});

const row = (id, claude, rules = { category: "dotaz", priority: "nizka", source: "rules", shield: noShield }) => ({ id, rules, claude });
const ai = (category, priority, shield, extra = {}) => ({ category, priority, language: "cs", source: "ai", reason: "", model: "claude-haiku-5-5", usage: null, ms: 1000, shield, ...extra });

test("what the filter did: changed, failed, a rules call, and runs that did not record it", () => {
  const rows = [
    row("a", ai("dotaz", "nizka", { ...noShield, called: true, ok: true, kinds: ["name", "phone"], count: 2 })),
    row("b", ai("dotaz", "nizka", { ...noShield, called: true, ok: true })),
    row("c", { ...ai("dotaz", "nizka", { ...noShield, called: true, reason: "request_failed" }), source: "rules", reason: "filter_down: request_failed" }),
    row("d", ai("dotaz", "nizka", { ...noShield, called: true, ok: false, reason: "restore_failed: http_503", kinds: ["account"], count: 1, draftRemoved: 2 })),
  ];
  const f = filterSummary(rows);
  assert.deepEqual(f, { asked: 4, recorded: 4, called: 4, changed: ["a", "d"], failed: [{ id: "c", reason: "request_failed" }, { id: "d", reason: "restore_failed: http_503" }], rulesCalled: [] });
  assert.deepEqual(filterLines(f), ["The filter changed 2 of 4 messages (a, d).", "It failed on 2: c (request_failed), d (restore_failed: http_503)."]);
  assert.equal(filterCell(rows[0]), "name, phone");
  assert.equal(filterCell(rows[1]), "none");
  assert.equal(filterCell(rows[2]), "failed: request_failed");
  assert.equal(filterCell(rows[3]), "account; restore_failed: http_503; 2 out of the draft");
  assert.equal(filterCell(row("e", null)), "-");
  // A 5 Nov run: Claude answers without a shield field.
  const old = filterSummary([row("p01", { ...ai("dotaz", "nizka"), shield: undefined })]);
  assert.deepEqual(filterLines(old), ["The filter: not recorded in this run (a run from before the filter, 9 Nov 2026)."]);
  assert.deepEqual(filterLines(filterSummary([row("p01", null)])), ["Rules only: the rules never call the filter."]);
  // The rules must never reach the filter.
  const leak = filterSummary([row("p01", null, { category: "dotaz", priority: "nizka", shield: { ...noShield, called: true } })]);
  assert.deepEqual(leak.rulesCalled, ["p01"]);
  assert.match(filterLines(leak)[0], /rules path called the filter on 1 \(p01\)/);
});

test("the PII details check flags a kept-back kind in the summary and anything in the draft", () => {
  const rows = [
    row("x1", ai("dotaz", "nizka", noShield, { details: { summary: ["name", "phone"], draft: [] } })),
    row("x2", ai("dotaz", "nizka", noShield, { details: { summary: ["card"], draft: [] } })),
    row("x3", ai("dotaz", "nizka", noShield, { details: { summary: [], draft: ["email"] } })),
    row("x4", ai("dotaz", "nizka", noShield)),
  ];
  assert.deepEqual(detailsSummary(rows), { checked: 3, summaryKept: ["x2"], draft: ["x3"] });
});

test("--compare: Claude's changes per message with the filter's part, and the rules must stay", () => {
  const set = { path: SETS.default, messages: [{ id: "m1", label: { category: "reklamace", priority: "vysoka" } }, { id: "m2", label: { category: "dotaz", priority: "nizka" } }, { id: "m3", label: { category: "dotaz", priority: "nizka" } }] };
  const rules = { category: "dotaz", priority: "nizka", source: "rules" };
  const earlier = { at: "2026-11-05T19:01:52.365Z", rows: [row("m1", ai("reklamace", "vysoka"), rules), row("m2", ai("dotaz", "nizka"), rules), row("m3", ai("dotaz", "nizka"), rules)] };
  const now = { rows: [
    row("m1", ai("reklamace", "stredni", { ...noShield, called: true, ok: true, kinds: ["name"], count: 1 }), rules),
    row("m2", ai("poptavka", "nizka", { ...noShield, called: true, ok: true }), rules),
    row("m3", ai("dotaz", "nizka", { ...noShield, called: true, ok: true }), rules),
  ] };
  const c = compareRuns(now, earlier, set, "test/out/eval-old.json");
  assert.equal(c.compared, 3);
  assert.deepEqual(c.rules, []);
  assert.deepEqual(c.claude.changed.map((x) => [x.id, x.touched, x.filter]), [["m1", true, "name"], ["m2", false, "none"]]);
  assert.deepEqual(c.claude.changed[0].before, { category: "reklamace", priority: "vysoka", source: "ai" });
  assert.deepEqual([c.claude.scoreBefore.both, c.claude.scoreNow.both], [3, 1]);
  const text = compareLines(c).join("\n");
  assert.match(text, /Rules: the same category and priority on all 3 messages\./);
  assert.match(text, /changed on 2 of 3 messages; the filter touched 1 \(m1\), not 1 \(m2\)\./);
  // A rules change is a bug or a change of the rules, and says so.
  const moved = { rows: now.rows.map((r) => (r.id === "m3" ? { ...r, rules: { ...rules, priority: "stredni" } } : r)) };
  assert.match(compareLines(compareRuns(moved, earlier, set, "x")).join("\n"), /\*\*The rules changed on 1 \(m3\)\.\*\*/);
  // Against a rules-only run, and from one, only the rules compare.
  const rulesOnly = { rows: earlier.rows.map((r) => ({ ...r, claude: null })) };
  assert.equal(compareRuns(now, rulesOnly, set, "x").why, "the earlier run has no Claude answers (a rules-only run)");
  assert.equal(compareRuns(rulesOnly, earlier, set, "x").why, "this run has no Claude answers");
});

test("--compare: a message the filter failed on is no message the filter left alone, and the rules' answers are named", () => {
  const set = { path: SETS.default, messages: ["m1", "m2", "m3", "m4"].map((id) => ({ id, label: { category: "reklamace", priority: "vysoka" } })) };
  const rules = { category: "dotaz", priority: "nizka", source: "rules" };
  const earlier = { rows: set.messages.map((m) => row(m.id, ai("reklamace", "vysoka"), rules)) };
  const hideFailed = { ...noShield, called: true, ok: false, reason: "request_failed" };
  const restoreFailed = { ...noShield, called: true, ok: false, reason: "restore_failed: http_503", kinds: ["name"], count: 1 };
  const now = { rows: [
    // The hide failed, so nothing went to Claude and the rules sorted it.
    row("m1", { ...ai("dotaz", "nizka", hideFailed), source: "rules", reason: "filter_down: request_failed" }, rules),
    // The hide worked and Claude did not answer: the rules again, but not the filter's doing.
    row("m2", { ...ai("dotaz", "nizka", { ...noShield, called: true, ok: true, kinds: ["name"], count: 1 }), source: "rules", reason: "http_529" }, rules),
    // The restore failed after Claude's answer: the filter did touch it.
    row("m3", ai("reklamace", "stredni", restoreFailed), rules),
    row("m4", ai("reklamace", "stredni", { ...noShield, called: true, ok: true }), rules),
  ] };
  const c = compareRuns(now, earlier, set, "x");
  assert.deepEqual(c.claude.changed.map((x) => [x.id, x.touched]), [["m1", "failed"], ["m2", true], ["m3", true], ["m4", false]]);
  assert.deepEqual([c.claude.rulesNow, c.claude.rulesBefore], [["m1", "m2"], []]);
  const text = compareLines(c).join("\n");
  assert.match(text, /changed on 4 of 4 messages; the filter touched 1 \(m3\), not 1 \(m4\), the filter failed on 1 \(m1\), so the rules sorted them, Claude gave no usable answer on 1 \(m2\), so the rules sorted them\./);
  assert.doesNotMatch(text, /not 2|not 1 \(m1/);
  assert.match(text, /the rules' answer where Claude's path fell back to the rules: 2 now \(m1, m2\), 0 before\./);
});

test("--compare: a rules change where ARES answered differently is named as ARES's, not as a bug", () => {
  const set = { path: SETS.default, messages: [{ id: "p1", label: { category: "poptavka", priority: "vysoka" } }, { id: "p2", label: { category: "poptavka", priority: "stredni" } }] };
  const r = (priority, ares) => ({ category: "poptavka", priority, source: "rules", ares });
  const earlier = { rows: [row("p1", null, r("vysoka", "found")), row("p2", null, r("stredni", "skipped"))] };
  const aresDown = { rows: [row("p1", null, r("stredni", "unavailable")), row("p2", null, r("stredni", "skipped"))] };
  const c = compareRuns(aresDown, earlier, set, "x");
  assert.deepEqual(c.rules, [], "no unexplained rules change: main() exits 0");
  assert.deepEqual(c.rulesAres.map((x) => [x.id, x.ares.before, x.ares.now]), [["p1", "found", "unavailable"]]);
  const text = compareLines(c).join("\n");
  assert.match(text, /The rules changed on 1 where ARES answered differently: p1 \(ARES answered found then, unavailable now\)/);
  assert.doesNotMatch(text, /\*\*The rules changed|same category and priority on all/);
  // The same ARES answer (or one not recorded) leaves the change unexplained: a bug or a change of the rules.
  const moved = { rows: [row("p1", null, r("stredni", "found")), row("p2", null, r("stredni", "skipped"))] };
  assert.deepEqual(compareRuns(moved, earlier, set, "x").rules.map((x) => x.id), ["p1"]);
  const unrecorded = { rows: [row("p1", null, { ...r("stredni"), ares: undefined }), row("p2", null, r("stredni", "skipped"))] };
  assert.deepEqual(compareRuns(unrecorded, earlier, set, "x").rules.map((x) => x.id), ["p1"]);
});

test("readRun takes saved runs only; resolveVersions finds the loaded build by its workflow version", (t) => {
  const dir = join(ROOT, "test", "out", "unit-eval");
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "report.json"), JSON.stringify({ kind: "eval-report", rows: [] }));
  assert.throws(() => readRun(join(dir, "report.json")), /is a report/);
  writeFileSync(join(dir, "other.json"), JSON.stringify({ rows: [{ id: "p01" }] }));
  assert.throws(() => readRun(join(dir, "other.json")), /not a saved eval run/);
  // A build folder under test/out/ with a made-up workflow version, as build.js writes "Nastavení".
  const versions = { prompt: "1".repeat(64), workflow: "2".repeat(64), filter: "3".repeat(64) };
  const config = JSON.stringify({ company: "Demo s.r.o.", versions });
  writeFileSync(join(dir, "1-prijem.json"), JSON.stringify({ nodes: [{ name: "Nastavení", parameters: { assignments: { assignments: [{ name: "config", value: config }] } } }] }));
  const found = resolveVersions([versions.workflow], [versions.prompt]);
  assert.deepEqual(found, { prompt: versions.prompt, promptSent: true, filter: versions.filter, workflow: versions.workflow, build: "test/out/unit-eval", notes: [] });
  // No Claude request reached the API (rules only, or the filter down): the build's prompt, marked as not sent.
  assert.equal(resolveVersions([versions.workflow], []).promptSent, false);
  assert.equal(resolveVersions([versions.workflow], []).prompt, versions.prompt);
  assert.match(resolveVersions([versions.workflow], ["4".repeat(64)]).notes.join(), /another prompt version than the build/);
  const unknown = resolveVersions(["5".repeat(64)], []);
  assert.equal(unknown.filter, null);
  assert.match(unknown.notes.join(), /filter version is unknown/);
  assert.match(resolveVersions(["5".repeat(64), "6".repeat(64)], []).notes.join(), /build changed during the run/);
});

// The 5 Nov 2026 runs live in the git-ignored test/out/, so a fresh copy of the repo skips this.
const NOV5 = join(ROOT, "test", "out", "eval-2026-11-05T19-01-52-365Z.json");
test("the rules numbers of the 5 Nov run stay 24/40 (category) and 28/40 (priority)", { skip: !existsSync(NOV5) && "no 5 Nov run in test/out/" }, () => {
  const s = score(readRun(NOV5), DEFAULT);
  assert.deepEqual([s.n, s.rules.cat, s.rules.pri, s.rules.both], [40, 24, 28, 24]);
  assert.deepEqual([s.claude.cat, s.claude.pri, s.claude.both], [40, 36, 36]);
});
