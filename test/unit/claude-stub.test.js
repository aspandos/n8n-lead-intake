import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { checkTriage, claudeHeaders, claudeRequest, nextStep, parseClaudeResponse, TRIAGE_SCHEMA, TRIAGE_SYSTEM, triageSystem } from "../../src/logic/claude.js";
import { INVENTED_STANDIN, LEFTOVER_TRIGGER, STUB_EMAIL, inquiryText, start, stubTriage } from "../claude-stub.js";
import {
  HANG_MAX_MS, PUBLIC_PROMPT, SHIELD_DOWN_URL, SHIELD_LEADS, SHIELD_PROMPT, STUB_URL, bodyText, hangProblems, inquiryProblems,
  leakProblems, receiptProblems, refusedProblems, retryProblems, shieldBuildProblems, shieldDownProblems, shieldResultProblems,
  standInKind, startHangingFilter, stillThere, storedProblems, systemProblems,
} from "../e2e.js";

// The Claude stub of test/e2e.js --shield and the e2e's own checks, on made-up data (every name, number, address and
// password here is invented). The stub runs on a free port and records into its own file under test/out/.
const FILE = join(ROOT, "test", "out", "unit-claude-stub", "requests.jsonl");
const HIDDEN = "Dobrý den, zavolejte mi prosím na [telefon A], jmenuji se [jméno B]. Poptáváme 40 sklenic s potiskem, jaká by byla cena?";
// The triage request of a filter build; `fallbacks` false is the step-down (and a build without the fallback).
const request = (message, fallbacks = true) => claudeRequest({ message }, { status: "skipped" }, { model: "claude-opus-5-5", system: triageSystem({ shield: true }), fallbacks });
const send = (url, body, headers = claudeHeaders()) =>
  fetch(url, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) })
    .then(async (r) => ({ statusCode: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }));
const HEX = "a".repeat(64);

test("the stub answers 429 once, refuses the beta on the retry, then answers the step-down with a triage the parser accepts", async () => {
  const stub = await start({ port: 0, file: FILE });
  try {
    const body = request(HIDDEN);
    // A key header must never reach the record (a stub build sends none; this one is a made-up value).
    const first = await send(stub.url, body, { ...claudeHeaders(), "x-api-key": "made-up-key-for-the-test" });
    assert.equal(first.statusCode, 429);
    assert.equal(first.headers["retry-after"], "1");
    const limited = parseClaudeResponse(first);
    assert.equal(limited.ok, false);
    assert.equal(limited.retryable, true);
    assert.equal(limited.retryAfter, 1);
    // The retry, the same request with the fallback: the beta refused, read as betaRefused, so the flow steps down.
    const refused = await send(stub.url, body);
    assert.equal(refused.statusCode, 400);
    const beta = parseClaudeResponse(refused);
    assert.equal(beta.betaRefused, true);
    assert.deepEqual(nextStep(beta, 1, { fallbacks: true }), { retry: true, waitSeconds: 0, fallbacks: false });
    // The step-down as "Vyhodnoť AI" sends it: the first body without `fallbacks`, the headers without the beta.
    const stepBody = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "fallbacks"));
    const third = await send(stub.url, stepBody, claudeHeaders({ fallbacks: false }));
    assert.equal(third.statusCode, 200);
    const result = parseClaudeResponse(third);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.model, "claude-opus-5-5");
    assert.ok(result.usage.input > 0 && result.usage.output > 0);
    assert.match(result.requestId, /^req_stub_\d{4}$/);
    assert.deepEqual([result.triage.category, result.triage.priority, result.triage.language], ["poptavka", "stredni", "cs"]);
    assert.ok(result.triage.summary.includes("[telefon A]"), "the summary repeats the first stand-in");
    assert.ok(!result.triage.summary.includes("[jméno B]"));
    // The raw draft holds the stand-in and the made-up address; checkTriage() strips the address.
    const raw = JSON.parse(JSON.parse(third.body).content[0].text);
    assert.ok(raw.reply_draft.includes("[telefon A]") && raw.reply_draft.includes(STUB_EMAIL));
    assert.ok(!result.triage.reply_draft.includes(STUB_EMAIL) && result.draftCleaned === true);
    assert.ok(checkTriage(raw));
    // The refusal comes once: the next request with the fallback is answered.
    assert.equal((await send(stub.url, request("Hello, please quote 8 jugs."))).statusCode, 200);
    // Every body is recorded, parsed, with its bytes' hash and whether a beta header came; no header value.
    assert.equal(stub.requests.length, 4);
    assert.equal(stub.requests[0].sha256, stub.requests[1].sha256);
    assert.deepEqual(stub.requests.map((r) => r.beta), [true, true, false, true]);
    assert.deepEqual(retryProblems(stub.requests), []);
    const lines = readFileSync(FILE, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.n, l.status, l.beta]), [[1, 429, true], [2, 400, true], [3, 200, false], [4, 200, true]]);
    assert.deepEqual(lines[0].body, body);
    const recorded = readFileSync(FILE, "utf8");
    assert.ok(!recorded.includes("made-up-key-for-the-test") && !/x-api-key|anthropic-version|server-side-fallback/i.test(recorded));
    for (const r of stub.requests) assert.deepEqual(Object.keys(r).sort(), ["beta", "body", "bytes", "method", "n", "path", "raw", "sha256", "status"]);
    // Anything but the triage request: 404 off the path, 400 for another body.
    assert.equal((await fetch(stub.url.replace("/v1/messages", "/v1/other"))).status, 404);
    assert.equal((await send(stub.url, "not json")).statusCode, 400);
  } finally {
    await stub.close();
  }
});

test("a fresh stub starts with the 429 again, empties its record, and keeps the beta refusal for a request with the fallback", async () => {
  const stub = await start({ port: 0, file: FILE });
  try {
    assert.equal(readFileSync(FILE, "utf8"), "");
    // Neither a 400 for another body nor a 404 uses up the 429.
    assert.equal((await send(stub.url, { messages: [{ role: "user", content: "no inquiry" }] })).statusCode, 400);
    assert.equal((await send(stub.url, request("Hello, please quote 8 jugs.", false), claudeHeaders({ fallbacks: false }))).statusCode, 429);
    // Without the fallback (a --haiku or public build) the retry is answered at once.
    const ok = parseClaudeResponse(await send(stub.url, request("Hello, please quote 8 jugs.", false), claudeHeaders({ fallbacks: false })));
    assert.equal(ok.ok, true);
    assert.equal(ok.triage.language, "en");
    assert.equal((await send(stub.url, request("Hello, please quote 8 jugs."))).statusCode, 400, "the first request with the fallback after the 429");
    assert.equal((await send(stub.url, request("Hello, please quote 8 jugs."))).statusCode, 200);
  } finally {
    await stub.close();
  }
});

test("the stub's triage follows the text: category, language, the first stand-in and the leftover trigger", () => {
  const complaint = stubTriage(`Dobrý den, reklamujeme rozbitou vázu. Peníze vraťte na účet [účet A]. ${LEFTOVER_TRIGGER}`);
  assert.equal(complaint.category, "reklamace");
  assert.equal(complaint.priority, "vysoka");
  assert.ok(complaint.summary.includes("[účet A]") && complaint.summary.includes(INVENTED_STANDIN));
  assert.ok(!complaint.reply_draft.includes(INVENTED_STANDIN));
  const english = stubTriage("Hello, please send the quote to [email A]. My name is [name B].");
  assert.deepEqual([english.category, english.language], ["poptavka", "en"]);
  assert.ok(english.summary.includes("[email A]") && english.reply_draft.startsWith("Hello"));
  const spam = stubTriage("We offer SEO services, first page of Google!");
  assert.deepEqual([spam.category, spam.priority, spam.reply_draft], ["spam", "nizka", ""]);
  const plain = stubTriage("Dobrý den, jak dlouho trvá doprava?");
  assert.equal(plain.category, "dotaz");
  assert.ok(!plain.summary.includes("[") && !plain.summary.includes(INVENTED_STANDIN));
  for (const t of [complaint, english, spam, plain]) assert.ok(checkTriage(t), JSON.stringify(t));
  assert.equal(inquiryText(request("A <b>tag</b>")), "A &lt;b&gt;tag&lt;/b&gt;");
});

test("still_there: any word or number of 3 signs or more of a detail, whole words, folded, stand-ins blanked", () => {
  assert.equal(stillThere("Bohumila Vrbová", "Volala paní VRBOVA."), true, "case and diacritics are folded");
  assert.equal(stillThere("Radomíra Šťastná", "Podpis: Šťastná"), true, "a detail ending in Š-like letters at the text's end");
  assert.equal(stillThere("Šťastná", "Šťastnáová"), false, "only whole words count");
  assert.equal(stillThere("Šťastná", "xŠťastná"), false);
  assert.equal(stillThere("+420 731 482 615", "volejte 731482615"), false, "a number glued to others is another word");
  assert.equal(stillThere("+420 731 482 615", "linka 482"), true);
  assert.equal(stillThere("+420 731 482 615", "IČO 27082440, 15 kusů"), false, "words under 3 signs and other numbers do not count");
  assert.equal(stillThere("Bohumila Vrbová", "zavolejte na [telefon A], jmenuji se [jméno B]"), false);
  assert.equal(stillThere("gareth.pembleton@example.com", "send it to [email A]"), false);
  assert.equal(stillThere("gareth.pembleton@example.com", "a Pembleton wrote"), true);
  assert.equal(stillThere("astma", "mám [zdravotní údaj A]"), false);
  assert.equal(stillThere("astma", "mám Astma"), true);
  // Loose and other-language stand-ins are blanked too, invented ones included.
  assert.equal(stillThere("Bohumila Vrbová", "[ Jméno B ], [phone A], [jméno Z]"), false);
  // Only stand-ins: a raw detail in square brackets, or after a stray "[", is still there.
  assert.equal(stillThere("Modrin4Kocka", "heslo [Modrin4Kocka]"), true);
  assert.equal(stillThere("Gareth Pembleton", "Hello, I am [Gareth Pembleton], quote please [name A]."), true);
  assert.equal(stillThere("gareth.pembleton@example.com", "write to [gareth.pembleton@example.com]"), true);
  assert.equal(stillThere("Gareth Pembleton", "Hi :-[ I am Gareth Pembleton, see [name A]."), true);
  assert.equal(stillThere("Gareth Pembleton", "[Gareth Pembleton A]"), true, "a stand-in shape needs a label the filter uses");
});

test("the leak test reads every key, string and number of a body; the filter's stand-ins pass, a raw detail does not", () => {
  const lead = SHIELD_LEADS.find((l) => l.id === "shield-phone");
  const clean = { n: 1, body: request(HIDDEN) };
  assert.deepEqual(leakProblems([clean], [lead]), []);
  const leaky = { n: 2, body: request(lead.input.message) };
  const problems = leakProblems([clean, leaky], [lead]);
  assert.ok(problems.length >= 2 && problems.every((p) => p.startsWith("stub request #2")), problems.join("\n"));
  // The lead's own name field counts too, even when its message does not hold it.
  assert.equal(leakProblems([{ n: 3, body: { note: "Bohumila" } }], [{ id: "x", details: [], input: { name: "Bohumila Vrbová" } }]).length, 1);
  assert.ok(bodyText({ a: [1, "b"], c: { d: "e" } }).split("\n").includes("d"));
  // Unparsed bytes are read as they are: the surname is in the name detail, the name field and the e-mail field.
  assert.equal(leakProblems([{ n: 4, body: null, raw: "x Vrbová y" }], [lead]).length, 3);
  // A raw detail put in square brackets is no stand-in and is caught.
  const english = SHIELD_LEADS.find((l) => l.id === "shield-email-en");
  const bracketed = { n: 5, body: request("Hello, I am [Gareth Pembleton], please quote 25 vases [name A].") };
  assert.ok(leakProblems([bracketed], [english]).some((p) => p.includes("Gareth Pembleton")));
  assert.deepEqual(leakProblems([{ n: 6, body: request("Hello, send the quote to [email A]. My name is [name B].") }], [english]), []);
});

test("the <inquiry> check: each body is one lead's hide, every lead reached, the first lead with its retries", () => {
  const hides = [{ id: "a", text: "první [jméno A]" }, { id: "b", text: "druhá <b>" }];
  // With the server-side fallback the first lead is sent three times: the 429, its retry, the step-down.
  const req = (n, text, fallbacks = true) => ({ n, method: "POST", path: "/v1/messages", body: request(text, fallbacks) });
  assert.deepEqual(inquiryProblems([req(1, hides[0].text), req(2, hides[0].text), req(3, hides[0].text, false), req(4, hides[1].text)], hides), []);
  assert.equal(inquiryProblems([req(1, hides[0].text), req(2, hides[0].text), req(3, hides[1].text)], hides).length, 1, "no step-down for the first lead");
  assert.equal(inquiryProblems([req(1, hides[0].text), req(2, hides[1].text)], hides).length, 1, "no retry for the first lead");
  assert.equal(inquiryProblems([req(1, hides[0].text), req(2, hides[0].text), req(3, hides[0].text, false), req(4, "druhá <b> s detailem")], hides).length, 2);
  // Without the fallback (a build that has none) the first lead is sent twice.
  assert.deepEqual(inquiryProblems([req(1, hides[0].text, false), req(2, hides[0].text, false), req(3, hides[1].text, false)], hides), []);
  assert.equal(inquiryProblems([{ n: 1, method: "GET", path: "/", body: null }], []).length, 1);
});

test("the retry check: the 429, the same bytes again, then the step-down without `fallbacks` and without the beta header", () => {
  const body = request(HIDDEN);
  const rest = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "fallbacks"));
  const at = (n, b, status, beta, sha = String(n)) => ({ n, status, raw: JSON.stringify(b), sha256: sha, beta, body: b });
  const first = at(1, body, 429, true, "s");
  const retry = at(2, body, 400, true, "s");
  const step = at(3, rest, 200, false);
  assert.deepEqual(retryProblems([first, retry, step]), []);
  const bad = {
    "the retry is other bytes": [first, at(2, { ...body, max_tokens: 1 }, 400, true), step],
    "the retry drops the beta header": [first, { ...retry, beta: false }, step],
    "the stub did not refuse the beta": [first, { ...retry, status: 200 }, step],
    "no step-down": [first, retry],
    "the step-down keeps fallbacks": [first, retry, at(3, body, 200, false)],
    "the step-down is rebuilt from the raw lead": [first, retry, at(3, { ...rest, messages: [{ role: "user", content: "<inquiry>\nVolejte +420 731 482 615\n</inquiry>" }] }, 200, false)],
    "the step-down reorders the keys": [first, retry, at(3, { messages: rest.messages, ...rest }, 200, false)],
    "the step-down keeps the beta header": [first, retry, { ...step, beta: true }],
    "the step-down is refused": [first, retry, { ...step, status: 400 }],
    "no 429 first": [{ ...first, status: 200 }, retry, step],
  };
  for (const [what, requests] of Object.entries(bad)) assert.ok(retryProblems(requests).length > 0, what);
  assert.equal(retryProblems([]).length, 1);
  // A build without the fallback: the retry is answered, and nothing more is due.
  const plain = (n, status) => at(n, rest, status, false, "p");
  assert.deepEqual(retryProblems([plain(1, 429), plain(2, 200)]), []);
  assert.equal(retryProblems([plain(1, 429), { ...plain(2, 200), raw: "{}", sha256: "q" }]).length, 1);
  assert.equal(retryProblems([plain(1, 429)]).length, 1);
});

test("every body the stub got carries the filter build's system prompt and schema (the receipts' prompt version)", () => {
  const ok = { n: 1, body: request(HIDDEN) };
  assert.deepEqual(systemProblems([ok, { n: 2, body: request(HIDDEN, false) }]), []);
  const publicPrompt = { n: 3, body: claudeRequest({ message: HIDDEN }, { status: "skipped" }, { model: "claude-opus-5-5", system: TRIAGE_SYSTEM }) };
  assert.equal(systemProblems([ok, publicPrompt]).length, 1);
  assert.match(systemProblems([publicPrompt])[0], new RegExp(PUBLIC_PROMPT.slice(0, 12)));
  const otherSchema = { n: 4, body: { ...ok.body, output_config: { ...ok.body.output_config, format: { type: "json_schema", schema: { ...TRIAGE_SCHEMA, required: ["category"] } } } } };
  assert.equal(systemProblems([otherSchema]).length, 1);
  assert.equal(systemProblems([{ n: 5, body: { ...ok.body, system: "plain text" } }]).length, 1);
  assert.equal(systemProblems([{ n: 6, body: null }]).length, 1);
});

test("receipts: the prompt version is there exactly when a request was sent (ai_off, daily_cap, filter_down never)", () => {
  const base = { v: 1, path: "rules", model: "", fallback: false, category: "poptavka", priority: "stredni", checks: "", ares_found: false, workflow: HEX };
  const j = (rc) => ({ source: rc.path === "claude" ? "ai" : "rules", triage: { category: "poptavka", priority: "stredni" }, receipt: rc });
  const input = { message: "Dobrý den.", name: "Made Up", email: "made.up@example.com" };
  for (const reason of ["ai_off", "daily_cap", "filter_down"]) {
    assert.deepEqual(receiptProblems("t", j({ ...base, reason, prompt: "" }), input), [], reason);
    assert.equal(receiptProblems("t", j({ ...base, reason, prompt: HEX }), input).length, 1, reason);
  }
  for (const reason of ["request_failed", "http_429", "bad_json", "other"]) {
    assert.deepEqual(receiptProblems("t", j({ ...base, reason, prompt: HEX }), input), [], reason);
    assert.equal(receiptProblems("t", j({ ...base, reason, prompt: "" }), input).length, 1, reason);
  }
  assert.deepEqual(receiptProblems("t", j({ ...base, path: "claude", model: "claude-opus-5-5", reason: "", prompt: HEX }), input), []);
  assert.equal(receiptProblems("t", j({ ...base, path: "claude", model: "claude-opus-5-5", reason: "", prompt: "" }), input).length, 1);
  assert.notEqual(SHIELD_PROMPT, PUBLIC_PROMPT);
});

// A lead-test answer as the filter build gives it for the shield-phone and shield-password leads (made-up values).
const phone = SHIELD_LEADS.find((l) => l.id === "shield-phone");
const phoneHide = { lang: "cs", text: HIDDEN, held: { "[telefon A]": "+420 731 482 615", "[jméno B]": "Bohumila Vrbová" }, kinds: ["name", "phone"] };
const answer = (summary, extra = {}) => ({
  rejected: false,
  source: "ai",
  ai: { ok: true, reason: "", model: "claude-opus-5-5" },
  flags: ["ico_missing", "draft_standin_removed", "draft_links_removed"],
  triage: { category: "poptavka", priority: "stredni", language: "cs", summary, reply_draft: "Dobrý den, děkujeme za Vaši zprávu a údaj (vynecháno). Odpověď Vám zašleme z adresy [adresa odstraněna]." },
  shield: { called: true, ok: true, reason: "", kinds: ["name", "phone"], count: 2, leftover: false, draftRemoved: 1 },
  receipt: { v: 1, path: "claude", reason: "", model: "claude-opus-5-5", fallback: false, category: "poptavka", priority: "stredni", checks: "ico_missing", ares_found: false, prompt: SHIELD_PROMPT, workflow: HEX },
  ...extra,
});

test("the --shield result check passes a restored answer and catches each way it can go wrong", () => {
  const good = answer("Odesílatel žádá o cenovou nabídku, uvádí +420 731 482 615.");
  assert.deepEqual(shieldResultProblems("t", good, phone, phoneHide), []);
  const bad = [
    answer("Odesílatel žádá o cenovou nabídku, uvádí [telefon A]."), // not restored
    answer("Odesílatel žádá o nabídku, uvádí +420 731 482 615, jméno [jméno B]."), // an allowlisted stand-in left
    answer(good.triage.summary, { triage: { ...good.triage, reply_draft: "Pište na bohumila.vrbova@example.com." } }),
    answer(good.triage.summary, { triage: { ...good.triage, reply_draft: "Dobrý den, paní Vrbová (vynecháno)." } }),
    answer(good.triage.summary, { triage: { ...good.triage, reply_draft: "Dobrý den, [telefon A]." } }),
    answer(good.triage.summary, { shield: { ...good.shield, kinds: ["name", "phone"], note: "Bohumila Vrbová" } }),
    answer(good.triage.summary, { shield: { ...good.shield, count: 1 } }),
    answer(good.triage.summary, { flags: [...good.flags, "filter_leftover"] }),
    answer(good.triage.summary, { flags: ["ico_missing", "draft_links_removed"] }),
    answer(good.triage.summary, { receipt: { ...good.receipt, prompt: PUBLIC_PROMPT } }),
    answer(good.triage.summary, { source: "rules", ai: { ok: false, reason: "http_429" } }),
  ];
  for (const [i, j] of bad.entries()) assert.ok(shieldResultProblems("t", j, phone, phoneHide).length > 0, `case ${i}`);
  // A hide whose first stand-in is no longer the lead's first detail makes the lead useless: reported.
  const moved = { ...phoneHide, text: "Jmenuji se [jméno B], volejte [telefon A]." };
  assert.ok(shieldResultProblems("t", good, phone, moved).some((p) => p.includes("no longer tests")));
});

test("kept kinds stay stand-ins, and the trigger lead must carry filter_leftover", () => {
  const password = SHIELD_LEADS.find((l) => l.id === "shield-password");
  const hide = { lang: "cs", text: "Dobrý den, heslo je [heslo A] Jak mám obnovit přístup? Jsem [jméno B].", held: { "[heslo A]": "Modrin4Kocka.", "[jméno B]": "Vlasta Kroupová" }, kinds: ["name", "secret"] };
  const kept = answer("Odesílatel má dotaz, uvádí [heslo A].", { shield: { called: true, ok: true, reason: "", kinds: ["name", "secret"], count: 2, leftover: false, draftRemoved: 1 } });
  kept.triage = { ...kept.triage, category: "dotaz", priority: "nizka" };
  kept.receipt = { ...kept.receipt, category: "dotaz", priority: "nizka" };
  assert.deepEqual(shieldResultProblems("t", kept, password, hide), []);
  const leaked = { ...kept, triage: { ...kept.triage, summary: "Odesílatel má dotaz, uvádí Modrin4Kocka." } };
  assert.ok(shieldResultProblems("t", leaked, password, hide).length > 0);
  const account = SHIELD_LEADS.find((l) => l.trigger);
  const accHide = { lang: "cs", text: "Peníze prosím vraťte na účet [účet A]. Značka testu: stub-leftover.", held: { "[účet A]": "2400711234/0100" }, kinds: ["account"] };
  const flagged = answer(`Odesílatel reklamuje dodané zboží, uvádí [účet A], kontakt ${INVENTED_STANDIN}.`, {
    flags: ["ico_missing", "filter_leftover", "draft_standin_removed", "draft_links_removed"],
    shield: { called: true, ok: true, reason: "", kinds: ["account"], count: 1, leftover: true, draftRemoved: 1 },
  });
  flagged.triage = { ...flagged.triage, category: "reklamace", priority: "vysoka" };
  flagged.receipt = { ...flagged.receipt, category: "reklamace", priority: "vysoka" };
  assert.deepEqual(shieldResultProblems("t", flagged, account, accHide), []);
  const unflagged = { ...flagged, flags: ["ico_missing", "draft_standin_removed", "draft_links_removed"] };
  assert.ok(shieldResultProblems("t", unflagged, account, accHide).some((p) => p.includes("filter_leftover")));
});

test("the stored form lead: row, team e-mail and receipt row", () => {
  const form = { id: "f", first: "phone", firstValue: "+420 731 482 615", details: phone.details, input: phone.input };
  const summary = "Odesílatel žádá o cenovou nabídku, uvádí +420 731 482 615.";
  const draft = "Dobrý den, děkujeme za Vaši zprávu a údaj (vynecháno). Odpověď Vám zašleme z adresy [adresa odstraněna].";
  const stored = {
    row: { shrnuti: summary, trideni: "AI" },
    team: { text: `Jméno: Made Up\nShrnutí: ${summary}\n\nZpráva:\n${phone.input.message}\n\nNávrh odpovědi (zkontrolujte):\n${draft}` },
    receipt: { path: "claude", reason: "", prompt: SHIELD_PROMPT },
  };
  assert.deepEqual(storedProblems("f", stored, form, phoneHide), []);
  assert.ok(storedProblems("f", { ...stored, team: { text: stored.team.text.replace(draft, "Volejte +420 731 482 615.") } }, form, phoneHide).length > 0);
  assert.ok(storedProblems("f", { ...stored, row: { shrnuti: "uvádí [telefon A]", trideni: "AI" } }, form, phoneHide).length > 0);
  assert.ok(storedProblems("f", { ...stored, receipt: { ...stored.receipt, prompt: PUBLIC_PROMPT } }, form, phoneHide).length > 0);
  assert.ok(storedProblems("f", { ...stored, row: undefined }, form, phoneHide).length > 0);
});

test("--shield-down: rules with filter_down, a receipt without a prompt version", () => {
  const input = { message: "Dobrý den.", name: "Made Up", email: "made.up@example.com" };
  const good = {
    rejected: false,
    source: "rules",
    ai: { ok: false, reason: "filter_down: request_failed" },
    flags: ["ico_missing", "ai_fallback: filter_down: request_failed"],
    triage: { category: "poptavka", priority: "stredni" },
    shield: { called: true, ok: false, reason: "request_failed", kinds: [], count: 0, leftover: false, draftRemoved: 0 },
    receipt: { v: 1, path: "rules", reason: "filter_down", model: "", fallback: false, category: "poptavka", priority: "stredni", checks: "ico_missing", ares_found: false, prompt: "", workflow: HEX },
  };
  assert.deepEqual(shieldDownProblems("t", good, input), []);
  assert.ok(shieldDownProblems("t", { ...good, receipt: { ...good.receipt, prompt: HEX } }, input).length > 0);
  assert.ok(shieldDownProblems("t", { ...good, source: "ai", ai: { ok: true, reason: "" } }, input).length > 0);
  assert.ok(shieldDownProblems("t", { ...good, ai: { ok: false, reason: "http_429" }, flags: ["ai_fallback: http_429"] }, input).length > 0);
  // A filter that does not answer is request_failed; any other filter_down code means it answered.
  const version = { ...good, ai: { ok: false, reason: "filter_down: version" }, flags: ["ai_fallback: filter_down: version"], shield: { ...good.shield, reason: "version" } };
  assert.ok(shieldDownProblems("t", version, input).length > 0);
});

test("--shield-down timing: two tries of about 3000 ms each, 1000 ms apart, 7 s or more in all", () => {
  const call = (arrived, held, extra = {}) => ({ method: "POST", path: "/v1/hide", arrived, dropped: arrived + held, cut: false, ...extra });
  const good = { ms: 7400, calls: [call(1000, 3004), call(5020, 3002)] };
  assert.deepEqual(hangProblems("t", good), []);
  const bad = {
    "one try only (no retryOnFail)": { ms: 7400, calls: [call(1000, 3004)] },
    "three tries": { ms: 11500, calls: [call(1000, 3004), call(5020, 3002), call(9040, 3001)] },
    "no timeout: cut by the test": { ms: 41500, calls: [call(1000, HANG_MAX_MS, { cut: true }), call(22000, HANG_MAX_MS, { cut: true })] },
    "a timeout of 1000 ms": { ms: 3400, calls: [call(1000, 1001), call(3020, 1002)] },
    "a timeout of 10 s": { ms: 21400, calls: [call(1000, 10004), call(12020, 10002)] },
    "no wait between the tries": { ms: 6400, calls: [call(1000, 3004), call(4010, 3002)] },
    "lead-test answered too soon": { ms: 6000, calls: good.calls },
    "another path": { ms: 7400, calls: [call(1000, 3004, { path: "/v1/restore" }), call(5020, 3002)] },
    "still open": { ms: 7400, calls: [call(1000, 3004), { ...call(5020, 0), dropped: null }] },
  };
  for (const [what, x] of Object.entries(bad)) assert.ok(hangProblems("t", x).length > 0, what);
  // The closed port: only the wait before the second try takes time.
  assert.deepEqual(refusedProblems("t", { ms: 1150 }), []);
  assert.equal(refusedProblems("t", { ms: 240 }).length, 1, "no wait: no second try");
});

test("the hanging filter records each request without its body and never answers", async () => {
  const filter = await startHangingFilter({ port: 0, maxMs: 1500 });
  try {
    const url = `http://127.0.0.1:${filter.port}/v1/hide?x=1`;
    const secret = "Volejte +420 731 482 615, Bohumila Vrbová";
    // A client that gives up after 300 ms, as the hide node does after its timeout.
    await assert.rejects(fetch(url, { method: "POST", body: JSON.stringify({ v: 1, lang: "cs", text: secret }), signal: AbortSignal.timeout(300) }));
    // A client that never gives up is cut by the filter after maxMs.
    await assert.rejects(fetch(url, { method: "POST", body: "{}" }));
    for (let i = 0; i < 50 && filter.calls.some((c) => c.dropped === null); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(filter.calls.length, 2);
    const [gaveUp, cut] = filter.calls;
    assert.deepEqual([gaveUp.method, gaveUp.path, gaveUp.cut, cut.cut], ["POST", "/v1/hide", false, true]);
    assert.ok(gaveUp.dropped - gaveUp.arrived >= 200 && gaveUp.dropped - gaveUp.arrived < 1500, `held ${gaveUp.dropped - gaveUp.arrived} ms`);
    assert.ok(cut.dropped - cut.arrived >= 1400, `cut after ${cut.dropped - cut.arrived} ms`);
    assert.ok(!JSON.stringify(filter.calls).includes("Vrbov"), "no body is kept");
    assert.deepEqual(Object.keys(gaveUp).sort(), ["arrived", "cut", "dropped", "method", "path"]);
  } finally {
    await filter.close();
    await filter.close();
  }
  // Closed again: a connection is refused, as on the build's closed port.
  await assert.rejects(fetch(`http://127.0.0.1:${filter.port}/v1/hide`, { method: "POST", body: "{}" }));
});

test("the build check wants the filter on, the Claude node on the stub without a credential, and the fallback for --shield", () => {
  const filter = "b".repeat(64);
  const config = { shield: true, aiEnabled: true, serverFallback: true, shieldUrl: "http://127.0.0.1:8077", versions: { filter, prompt: SHIELD_PROMPT, workflow: HEX } };
  const nodes = {
    "Skryj osobní údaje": { parameters: { url: "http://127.0.0.1:8077/v1/hide" } },
    Claude: { parameters: { url: STUB_URL, authentication: "none" } },
  };
  const node = (name) => nodes[name];
  assert.deepEqual(shieldBuildProblems({ config, node }, { filter }), []);
  assert.equal(shieldBuildProblems({ config, node }, { down: true, filter }).length, 1, "a --shield-down build has the closed port");
  // Without the server-side fallback the beta step-down never runs: --shield refuses, --shield-down does not need it.
  assert.ok(shieldBuildProblems({ config: { ...config, serverFallback: false }, node }, { filter }).some((p) => p.includes("fallback")));
  const down = { ...config, serverFallback: false, shieldUrl: SHIELD_DOWN_URL };
  assert.deepEqual(shieldBuildProblems({ config: down, node: (n) => (n === "Skryj osobní údaje" ? { parameters: { url: `${SHIELD_DOWN_URL}/v1/hide` } } : nodes[n]) }, { down: true, filter }), []);
  const real = { ...nodes, Claude: { parameters: { url: "https://api.anthropic.com/v1/messages", authentication: "predefinedCredentialType" }, credentials: { anthropicApi: {} } } };
  assert.ok(shieldBuildProblems({ config, node: (n) => real[n] }, { filter }).some((p) => p.includes("stub")));
  assert.ok(shieldBuildProblems({ config: { ...config, shield: false }, node }, { filter }).length > 0);
  assert.ok(shieldBuildProblems({ config: { ...config, versions: { ...config.versions, prompt: PUBLIC_PROMPT } }, node }, { filter }).length > 0);
  assert.equal(standInKind("[jméno A]"), "name");
  assert.equal(standInKind("[email B]"), "email");
  assert.equal(standInKind("[zdravotní údaj C]"), "health");
  assert.equal(standInKind("[heslo AA]"), "secret");
  assert.equal(standInKind("[odkaz odstraněn]"), "");
});
