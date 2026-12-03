import { after, before, describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { SHIELD_SERVER, shieldCommand, startShield } from "../../scripts/shield.js";
import {
  checkHidden, checkRestored, DRAFT_MARKER, hasLeftover, hideRequest, markDraft, restoreRequest, SHIELD_FAILURES, SHIELD_MAX_HELD,
  shieldAlert,
} from "../../src/logic/shield.js";
import { checkTriage, triageSystem } from "../../src/logic/claude.js";
import { flagLabel, teamEmail } from "../../src/logic/emails.js";
import { normalizeLead } from "../../src/logic/normalize.js";
import { processLead } from "../../src/logic/pipeline.js";
import { receiptRow } from "../../src/logic/receipt.js";

// The n8n side of the personal-data filter (src/logic/shield.js, DESIGN-SHIELD.md 4.6 and 4.10, the build spec's
// "n8n nodes"): the checks on the service's two answers, then the whole chain against the real service
// (server/shield/server.py, started with the production command on a free loopback port). Every name, number and
// address here is made up; the card is the published test number 4111 1111 1111 1111.

const FILTER = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter;
const OTHER_FILTER = "0".repeat(64);
const V = JSON.parse(readFileSync(new URL("../fixtures/receipts/vectors.json", import.meta.url), "utf8"));
const VERSIONS = { prompt: V.P, workflow: V.W };
const RECEIVED = "2026-11-09T10:00:00.000Z";

const ok200 = (body) => ({ statusCode: 200, headers: { "content-type": "application/json; charset=utf-8" }, body });
const HIDDEN_TEXT = "Dobrý den, jmenuji se [jméno A], volejte na [telefon B].";
const HELD = { "[jméno A]": "Radka Pokusná", "[telefon B]": "602 111 333" };
const hideAnswer = (over = {}) => ({ v: 1, lang: "cs", text: HIDDEN_TEXT, held: HELD, kinds: ["name", "phone"], filter: FILTER, ...over });
const CS = { lang: "cs", filter: FILTER };

/** Every stand-in key from A to ZZZ, as the filter writes them: 26 single, 26 doubled and 26 tripled letters. */
function manyHeld(count) {
  const held = {};
  for (let i = 0; i < count; i++) {
    const letter = String.fromCharCode(65 + (i % 26));
    held[`[e-mail ${letter.repeat(1 + Math.floor(i / 26))}]`] = `kontakt${String(i).padStart(2, "0")}@example.com`;
  }
  return held;
}

// --- checkHidden: the answer of POST /v1/hide ------------------------------------------------------------------------

test("checkHidden accepts the service's shapes: labels with spaces and diacritics, doubled letters, 78 entries, none", () => {
  assert.deepEqual(checkHidden(ok200(hideAnswer()), CS), { ok: true, text: HIDDEN_TEXT, held: HELD, kinds: ["name", "phone"], count: 2 });
  // n8n parses a JSON answer itself; a stub may pass the text.
  assert.deepEqual(checkHidden(ok200(JSON.stringify(hideAnswer())), CS), checkHidden(ok200(hideAnswer()), CS));
  // An empty held map passes: the filter found nothing, and the text goes as typed.
  assert.deepEqual(checkHidden(ok200(hideAnswer({ text: "Máte otevřeno i v sobotu?", held: {}, kinds: [] })), CS), { ok: true, text: "Máte otevřeno i v sobotu?", held: {}, kinds: [], count: 0 });
  const shapes = {
    "[zdravotní údaj A]": "po operaci kyčle",
    "[rodné číslo B]": "010101/0001",
    "[jméno AA]": "Radka Pokusná",
    "[telefon ZZ]": "602 111 333",
    "[e-mail AAA]": "radka.pokusna@example.com",
  };
  const many = checkHidden(ok200(hideAnswer({ text: Object.keys(shapes).join(" "), held: shapes, kinds: ["phone", "name", "health", "birth_number", "email", "name"] })), CS);
  assert.equal(many.ok, true, JSON.stringify(many));
  assert.deepEqual(many.kinds, ["birth_number", "email", "health", "name", "phone"], "kinds sorted and unique");
  const en = { "[health detail A]": "diabetes", "[date of birth B]": "1 April 1990", "[name C]": "John Example" };
  assert.equal(checkHidden(ok200(hideAnswer({ lang: "en", text: Object.keys(en).join(", "), held: en, kinds: ["birth_date", "health", "name"] })), { lang: "en", filter: FILTER }).ok, true);
  // The filter's letters run A to Z, AA to ZZ and AAA to ZZZ: 78 is the most one hide can hold.
  assert.equal(SHIELD_MAX_HELD, 78);
  const held78 = manyHeld(78);
  assert.ok("[e-mail ZZZ]" in held78);
  const full = checkHidden(ok200(hideAnswer({ text: Object.keys(held78).join(" "), held: held78, kinds: ["email"] })), CS);
  assert.equal(full.ok, true);
  assert.equal(full.count, 78);
});

test("checkHidden gives each failure its fixed code (request_failed, http_NNN, bad_answer, version, leak_check)", () => {
  assert.deepEqual(SHIELD_FAILURES, ["request_failed", "http_NNN", "bad_answer", "version", "leak_check"]);
  const held = (h) => ok200(hideAnswer({ held: h }));
  const cases = [
    ["no answer (n8n's error item)", { error: "connect ECONNREFUSED 127.0.0.1:8077" }, "request_failed"],
    ["no status", { body: hideAnswer() }, "request_failed"],
    ["nothing", null, "request_failed"],
    ["status 0", { statusCode: 0, body: hideAnswer() }, "request_failed"],
    ["503 timeout", { statusCode: 503, body: { v: 1, error: "timeout" } }, "http_503"],
    ["422 too many details", { statusCode: 422, body: { v: 1, error: "too_many_details" } }, "http_422"],
    ["404", { statusCode: 404, body: "" }, "http_404"],
    ["a status no server sends", { statusCode: 700, body: hideAnswer() }, "bad_answer"],
    ["not JSON", ok200("<html>Bad gateway</html>"), "bad_answer"],
    ["a JSON array", ok200([hideAnswer()]), "bad_answer"],
    ["an empty body", ok200(""), "bad_answer"],
    ["v 2", ok200(hideAnswer({ v: 2 })), "bad_answer"],
    ["v as text", ok200(hideAnswer({ v: "1" })), "bad_answer"],
    ["another language", ok200(hideAnswer({ lang: "en" })), "bad_answer"],
    ["text not a string", ok200(hideAnswer({ text: 5 })), "bad_answer"],
    ["text missing", ok200(hideAnswer({ text: undefined })), "bad_answer"],
    ["held an array", held([["[jméno A]", "Radka Pokusná"]]), "bad_answer"],
    ["held null", held(null), "bad_answer"],
    ["a key without brackets", held({ "jméno A": "Radka Pokusná" }), "bad_answer"],
    ["a small letter", held({ "[jméno a]": "Radka Pokusná" }), "bad_answer"],
    ["two different letters", held({ "[jméno AB]": "Radka Pokusná" }), "bad_answer"],
    ["four letters", held({ "[jméno AAAA]": "Radka Pokusná" }), "bad_answer"],
    ["no label", held({ "[A]": "Radka Pokusná" }), "bad_answer"],
    ["a space before the label", held({ "[ jméno A]": "Radka Pokusná" }), "bad_answer"],
    ["two spaces before the letter", held({ "[jméno  A]": "Radka Pokusná" }), "bad_answer"],
    ["a label over 40 signs", held({ [`[${"x".repeat(41)} A]`]: "Radka Pokusná" }), "bad_answer"],
    ["a bracket in the label", held({ "[jm[éno A]": "Radka Pokusná" }), "bad_answer"],
    ["a line break in the label", held({ "[jméno\nx A]": "Radka Pokusná" }), "bad_answer"],
    ["a value not a string", held({ "[jméno A]": 5 }), "bad_answer"],
    ["a value null", held({ "[jméno A]": null }), "bad_answer"],
    // 79 keys of the right shape, so only the count can fail them (manyHeld(79) would end in "[e-mail AAAA]").
    ["79 entries", ok200(hideAnswer({ held: { ...manyHeld(78), "[jméno A]": "Radka Pokusná" }, text: "" })), "bad_answer"],
    ["kinds not a list", ok200(hideAnswer({ kinds: "name" })), "bad_answer"],
    ["kinds missing", ok200(hideAnswer({ kinds: undefined })), "bad_answer"],
    ["a kind in capitals", ok200(hideAnswer({ kinds: ["Name"] })), "bad_answer"],
    ["a kind not a string", ok200(hideAnswer({ kinds: [5] })), "bad_answer"],
    ["another filter", ok200(hideAnswer({ filter: OTHER_FILTER })), "version"],
    ["no filter in the answer", ok200(hideAnswer({ filter: undefined })), "version"],
    ["the filter in capitals", ok200(hideAnswer({ filter: FILTER.toUpperCase() })), "version"],
    ["a detail left in the text", ok200(hideAnswer({ text: "Dobrý den, jmenuji se Radka Pokusná, volejte na [telefon B]." })), "leak_check"],
  ];
  for (const [what, res, code] of cases) assert.deepEqual(checkHidden(res, CS), { ok: false, code }, what);
  // The build's own filter hash decides: none, an empty one or one that is no hash fails as version.
  for (const filter of [undefined, "", "abc", 42]) assert.deepEqual(checkHidden(ok200(hideAnswer({ filter })), { lang: "cs", filter }), { ok: false, code: "version" }, String(filter));
  assert.deepEqual(checkHidden(ok200(hideAnswer()), { lang: "cs" }), { ok: false, code: "version" });
  assert.deepEqual(checkHidden(ok200(hideAnswer())), { ok: false, code: "bad_answer" }, "no language sent: no answer can match it");
});

test("leak_check: a held value of 3 or more signs as a whole word, in NFC and any case, with Unicode word edges", () => {
  // A value that starts and ends with a letter outside ASCII: JavaScript's \b would see no word edge next to Ř or ý.
  const value = "Řehoř Šťastný";
  const check = (text, held = { "[jméno A]": value }) => checkHidden(ok200(hideAnswer({ text, held, kinds: ["name"] })), CS);
  const leaks = [
    "Řehoř Šťastný píše o nabídku.",
    "Píše Řehoř Šťastný",
    "Píše Řehoř Šťastný.",
    "Píše (Řehoř Šťastný), [jméno A].",
    "píše řehoř šťastný.",
    "PÍŠE ŘEHOŘ ŠŤASTNÝ.",
    `Píše ${value.normalize("NFD")}.`,
    "Píše Řehoř\n  Šťastný.",
  ];
  for (const text of leaks) assert.deepEqual(check(text), { ok: false, code: "leak_check" }, JSON.stringify(text));
  const clean = [
    "Píše [jméno A].",
    "Píše ŘŘehoř Šťastný.", // part of a longer word, not the value
    "Píše Řehoř Šťastnýho.", // an inflected form is the filter's known gap, not the check's
    "Píše Řehoř Šťastný2.",
    "Píše Řehoř, Šťastný.",
  ];
  for (const text of clean) assert.equal(check(text).ok, true, JSON.stringify(text));
  // Under 3 signs nothing is checked (it would match ordinary text); 3 signs are.
  assert.equal(check("Al píše.", { "[jméno A]": "Al" }).ok, true);
  assert.deepEqual(check("Píše Ota.", { "[jméno A]": "Ota" }), { ok: false, code: "leak_check" });
  // Regex signs in a value are literal.
  const mail = { "[e-mail A]": "radka.pokusna+1@example.com" };
  assert.deepEqual(check("Pište na radka.pokusna+1@example.com.", mail), { ok: false, code: "leak_check" });
  assert.equal(check("Pište na radkaXpokusna+1@exampleXcom.", mail).ok, true);
  // The stand-ins themselves are no leak, even when a value is a label's word.
  assert.equal(check("Volejte na [telefon A].", { "[telefon A]": "telefon" }).ok, true);
  // The filter often holds a value with its quotes, brackets or full stop, or with part of its cue; a repeat written
  // without them is the same detail.
  const held = [
    ["„Tajne123“.", "Dobrý den, heslo je [heslo A] Tajne123 nefunguje ani po resetu."],
    ['"BlueFox77".', "My password is [heslo A] BlueFox77 does not work."],
    ["'BlueFox77'.", "My password is [heslo A] bluefox77 does not work."],
    ["(Tajne123)", "Heslo [heslo A] nefunguje, Tajne123 jsem zadal třikrát."],
    ["„Řehoř Šťastný“,", "Píše [heslo A] a podepsán je Řehoř Šťastný."],
    ["is 12/03/1985", "My date of birth [heslo A], and 12/03/1985 is on my card."],
    [": 1985-03-12, again 1985-03-12", "DOB[heslo A]. Born 1985-03-12."],
  ];
  for (const [value, text] of held) assert.deepEqual(check(text, { "[heslo A]": value }), { ok: false, code: "leak_check" }, value);
  // Without a repeat it passes, and a short number shared with ordinary text is no leak: only a word of 6 signs or
  // more with a digit counts on its own.
  assert.equal(check("Dobrý den, heslo je [heslo A] a nefunguje.", { "[heslo A]": "„Tajne123“." }).ok, true);
  assert.equal(check("Bydlím na [adresa A], chci 120 váz.", { "[adresa A]": "Zkušební 12, 120 00 Praha 2" }).ok, true);
  assert.equal(check("Narozen [heslo A], objednávka 12/03.", { "[heslo A]": "is 12/03/1985" }).ok, true);
});

// --- checkRestored: the answer of POST /v1/restore -------------------------------------------------------------------

const R_HELD = { "[jméno A]": "Radka Pokusná", "[telefon B]": "602 111 333", "[heslo C]": "ModrySlon42" };
const TRIAGE = {
  category: "poptavka",
  priority: "stredni",
  summary: "Zákaznice [jméno A] (tel. [telefon B]) chce nabídku na 40 váz, heslo [heslo C].",
  language: "cs",
  reply_draft: "Dobrý den, [jméno A], děkujeme za zprávu. Zašleme Vám nabídku.",
};
const RESTORED_SUMMARY = "Zákaznice Radka Pokusná (tel. 602 111 333) chce nabídku na 40 váz, heslo [heslo C].";
const MARKED_DRAFT = "Dobrý den, (vynecháno), děkujeme za zprávu. Zašleme Vám nabídku.";
const restoreAnswer = (over = {}) => ({
  v: 1,
  values: { summary: RESTORED_SUMMARY, reply_draft: MARKED_DRAFT },
  leftover: { summary: false, reply_draft: false },
  kept: ["secret"],
  draft_removed: 1,
  filter: FILTER,
  ...over,
});
const R_OPTS = { lang: "cs", held: R_HELD, triage: TRIAGE, filter: FILTER };

test("restoreRequest: the held map of the hide and Claude's summary and draft, in the hide's language", () => {
  assert.deepEqual(restoreRequest({ lang: "cs", held: R_HELD }, TRIAGE), { v: 1, lang: "cs", held: R_HELD, values: { summary: TRIAGE.summary, reply_draft: TRIAGE.reply_draft } });
  assert.equal(restoreRequest({ lang: "en", held: {} }, TRIAGE).lang, "en");
  assert.deepEqual(restoreRequest(null, {}), { v: 1, lang: "cs", held: {}, values: { summary: "", reply_draft: "" } });
});

test("checkRestored accepts the service's answer: the summary by policy, only markers in the draft, then checkTriage", () => {
  const good = checkRestored(ok200(restoreAnswer()), R_OPTS);
  assert.deepEqual(good, {
    ok: true,
    code: "",
    triage: { ...TRIAGE, summary: RESTORED_SUMMARY, reply_draft: MARKED_DRAFT },
    draftCleaned: false,
    leftover: false,
    draftRemoved: 1,
    flags: ["draft_standin_removed"],
  });
  assert.deepEqual(checkRestored(ok200(JSON.stringify(restoreAnswer())), R_OPTS), good);
  // Nothing held and nothing to mark: no flag.
  const plainTriage = { ...TRIAGE, summary: "Zákaznice chce nabídku.", reply_draft: "Dobrý den, děkujeme." };
  const quiet = checkRestored(ok200(restoreAnswer({ values: { summary: plainTriage.summary, reply_draft: plainTriage.reply_draft }, kept: [], draft_removed: 0 })), { lang: "cs", held: {}, triage: plainTriage, filter: FILTER });
  assert.deepEqual([quiet.ok, quiet.flags, quiet.leftover, quiet.draftRemoved], [true, [], false, 0]);
  // The service's leftover sets filter_leftover; so does a stand-in it did not flag (review point 13).
  assert.deepEqual(checkRestored(ok200(restoreAnswer({ leftover: { summary: true, reply_draft: false } })), R_OPTS).flags, ["filter_leftover", "draft_standin_removed"]);
  const invented = checkRestored(ok200(restoreAnswer({ values: { summary: `${RESTORED_SUMMARY} Volá i [jméno Z].`, reply_draft: MARKED_DRAFT } })), R_OPTS);
  assert.equal(invented.leftover, true);
  assert.deepEqual(invented.flags, ["filter_leftover", "draft_standin_removed"]);
  // A kept stand-in (the exact held token) is no leftover.
  assert.equal(hasLeftover(RESTORED_SUMMARY, R_HELD), false);
  assert.equal(hasLeftover(`${RESTORED_SUMMARY} [jméno Z]`, R_HELD), true);
  // A stand-in shape the service left in the draft still becomes the marker in JS.
  const missed = checkRestored(ok200(restoreAnswer({ values: { summary: RESTORED_SUMMARY, reply_draft: `${MARKED_DRAFT} Pozdravujte [Jméno Z].` }, draft_removed: 0 })), R_OPTS);
  assert.equal(missed.triage.reply_draft, `${MARKED_DRAFT} Pozdravujte (vynecháno).`);
  assert.deepEqual([missed.draftRemoved, missed.flags], [1, ["draft_standin_removed"]]);
  // English: the English marker.
  const en = checkRestored(ok200(restoreAnswer({ values: { summary: "Customer John Example wants a quote.", reply_draft: "Dear [name A], thank you." }, kept: [], draft_removed: 0 })), { lang: "en", held: { "[name A]": "John Example" }, triage: { ...TRIAGE, language: "en", summary: "Customer [name A] wants a quote.", reply_draft: "Dear [name A], thank you." }, filter: FILTER });
  assert.equal(en.triage.reply_draft, "Dear (left out), thank you.");
  assert.deepEqual(DRAFT_MARKER, { cs: "(vynecháno)", en: "(left out)" });
  // checkTriage runs on the restored summary: one line, at most 160 characters.
  const long = checkRestored(ok200(restoreAnswer({ values: { summary: `Zákaznice Radka Pokusná\n${"chce nabídku ".repeat(20)}`, reply_draft: MARKED_DRAFT } })), R_OPTS);
  assert.ok(long.triage.summary.length <= 160 && long.triage.summary.endsWith("…"), long.triage.summary);
  assert.ok(long.triage.summary.startsWith("Zákaznice Radka Pokusná chce nabídku"), long.triage.summary);
});

test("checkRestored fails closed with its code: Claude's category stands, the summary keeps its stand-ins, the draft gets markers", () => {
  const cases = [
    ["no answer", { error: "ETIMEDOUT" }, "request_failed"],
    ["503 timeout", { statusCode: 503, body: { v: 1, error: "timeout" } }, "http_503"],
    ["400 bad_field", { statusCode: 400, body: { v: 1, error: "bad_field" } }, "http_400"],
    ["not JSON", ok200("<html>"), "bad_answer"],
    ["v 2", ok200(restoreAnswer({ v: 2 })), "bad_answer"],
    ["no values", ok200(restoreAnswer({ values: undefined })), "bad_answer"],
    ["values a list", ok200(restoreAnswer({ values: [RESTORED_SUMMARY, MARKED_DRAFT] })), "bad_answer"],
    ["summary not a string", ok200(restoreAnswer({ values: { summary: 5, reply_draft: MARKED_DRAFT } })), "bad_answer"],
    ["no draft", ok200(restoreAnswer({ values: { summary: RESTORED_SUMMARY } })), "bad_answer"],
    ["no leftover", ok200(restoreAnswer({ leftover: undefined })), "bad_answer"],
    ["leftover as text", ok200(restoreAnswer({ leftover: { summary: "no", reply_draft: false } })), "bad_answer"],
    ["kept not a list", ok200(restoreAnswer({ kept: "secret" })), "bad_answer"],
    ["a kept kind in capitals", ok200(restoreAnswer({ kept: ["Secret"] })), "bad_answer"],
    ["draft_removed negative", ok200(restoreAnswer({ draft_removed: -1 })), "bad_answer"],
    ["draft_removed a fraction", ok200(restoreAnswer({ draft_removed: 1.5 })), "bad_answer"],
    ["draft_removed as text", ok200(restoreAnswer({ draft_removed: "1" })), "bad_answer"],
    ["draft_removed missing", ok200(restoreAnswer({ draft_removed: undefined })), "bad_answer"],
    ["another filter", ok200(restoreAnswer({ filter: OTHER_FILTER })), "version"],
    ["no filter", ok200(restoreAnswer({ filter: undefined })), "version"],
    // The draft never gets a detail back: a held value in it that Claude did not write came from the restore.
    ["a value back in the draft", ok200(restoreAnswer({ values: { summary: RESTORED_SUMMARY, reply_draft: "Dobrý den, Radka Pokusná, děkujeme za zprávu." } })), "leak_check"],
  ];
  for (const [what, res, code] of cases) {
    const out = checkRestored(res, R_OPTS);
    assert.deepEqual(out, {
      ok: false,
      code,
      triage: { ...TRIAGE, reply_draft: MARKED_DRAFT },
      draftCleaned: false,
      leftover: false,
      draftRemoved: 1,
      flags: ["filter_restore_failed", "draft_standin_removed"],
    }, what);
    for (const value of Object.values(R_HELD)) assert.ok(!JSON.stringify(out.triage).includes(value), `${what}: ${value}`);
  }
  assert.equal(checkRestored(ok200(restoreAnswer()), { ...R_OPTS, filter: "" }).code, "version");
  // Without a stand-in in Claude's draft, only filter_restore_failed.
  const bare = checkRestored({ error: "ETIMEDOUT" }, { ...R_OPTS, triage: { ...TRIAGE, reply_draft: "Dobrý den, děkujeme." } });
  assert.deepEqual([bare.flags, bare.draftRemoved, bare.triage.reply_draft], [["filter_restore_failed"], 0, "Dobrý den, děkujeme."]);
  // A held word Claude wrote itself is no leak ("Praha" held as an address, and the draft names the branch).
  const branch = { ...TRIAGE, reply_draft: "Naše pobočka Praha má otevřeno." };
  const fine = checkRestored(ok200(restoreAnswer({ values: { summary: "Zákaznice z Praha.", reply_draft: branch.reply_draft }, kept: [], draft_removed: 0 })), { lang: "cs", held: { "[adresa A]": "Praha" }, triage: branch, filter: FILTER });
  assert.equal(fine.ok, true);
});

test("markDraft: held stand-ins, loose and invented ones become the marker; the draft clean-up's own words stay", () => {
  const text = "Dobrý den, [jméno A], [Telefon B], [ jméno C ], [date of birth D], [jméno ZZ] a (jméno E). [odkaz odstraněn]";
  assert.deepEqual(markDraft(text, { "[jméno A]": "Radka Pokusná" }, "cs"), {
    text: "Dobrý den, (vynecháno), (vynecháno), (vynecháno), (vynecháno), (vynecháno) a (jméno E). [odkaz odstraněn]",
    count: 5,
  });
  assert.deepEqual(markDraft("Dear [name A].", {}, "en"), { text: "Dear (left out).", count: 1 });
  assert.deepEqual(markDraft("Děkujeme.", {}, "cs"), { text: "Děkujeme.", count: 0 });
  // A held stand-in without its brackets, or in round ones, is a stand-in too (decision 6); the letters must match
  // exactly, so the Czech "a" after a label word stays.
  const held = { "[jméno A]": "Radka Pokusná", "[telefon B]": "602 111 333", "[rodné číslo C]": "855101 1227" };
  assert.deepEqual(markDraft("Jméno A volal, zavoláme na telefon B (tel. telefon B), (jméno A) a rodné  číslo C. Pošlete telefon a e-mail, jméno Anna.", held, "cs"), {
    text: "(vynecháno) volal, zavoláme na (vynecháno) (tel. (vynecháno)), (vynecháno) a (vynecháno). Pošlete telefon a e-mail, jméno Anna.",
    count: 5,
  });
  assert.deepEqual(markDraft("Dear Name A, we will call phone B.", { "[name A]": "John Example", "[phone B]": "020 7946 0000" }, "en"), { text: "Dear (left out), we will call (left out).", count: 2 });
});

test("checkRestored with the restore call failed: held stand-ins with or without brackets all become the marker", () => {
  // Only the JS marking runs then (the service's own bare-form step did not), so it must catch "jméno A" too.
  const held = { "[jméno A]": "Radka Pokusná", "[telefon B]": "602 111 333" };
  const triage = { ...TRIAGE, summary: "Zákaznice [jméno A], tel. [telefon B].", reply_draft: "Dobrý den, paní jméno A, zavoláme Vám na telefon B nebo na číslo [Telefonu B]." };
  for (const res of [{ statusCode: 503, headers: {}, body: { v: 1, error: "timeout" } }, { error: "ETIMEDOUT" }]) {
    const out = checkRestored(res, { lang: "cs", held, triage, filter: FILTER });
    assert.equal(out.ok, false);
    assert.equal(out.triage.reply_draft, "Dobrý den, paní (vynecháno), zavoláme Vám na (vynecháno) nebo na číslo (vynecháno).");
    assert.equal(out.triage.summary, triage.summary, "the summary keeps its stand-ins");
    assert.deepEqual([out.draftRemoved, out.flags], [3, ["filter_restore_failed", "draft_standin_removed"]]);
  }
});

test("flagLabel: the filter's flags in Czech words for the team, without commas; every other flag as its code", () => {
  const words = {
    filter_leftover: /^ve shrnutí nebo v návrhu odpovědi zůstala zástupná značka osobního údaje \(filter_leftover\)$/,
    filter_restore_failed: /^filtr osobních údajů nevrátil údaje do shrnutí: .* \(filter_restore_failed\)$/,
    draft_standin_removed: /^zástupné značky .* \(vynecháno\) nebo \(left out\) \(draft_standin_removed\)$/,
  };
  for (const [flag, re] of Object.entries(words)) assert.match(flagLabel(flag), re, flag);
  const down = {
    request_failed: "služba neodpověděla",
    bad_answer: "odpověď v nečekaném tvaru",
    version: "verze filtru neodpovídá workflow",
    leak_check: "skrytý text stále obsahoval některý z údajů",
    http_503: "chyba HTTP 503",
    http_413: "chyba HTTP 413",
  };
  for (const [code, why] of Object.entries(down)) {
    const flag = `ai_fallback: filter_down: ${code}`;
    assert.equal(flagLabel(flag), `filtr osobních údajů nefungoval (${why}): k AI se nic neodeslalo a zprávu roztřídila pravidla (${flag})`, code);
  }
  for (const flag of ["ico_missing", "ai_fallback: http_529 overloaded_error", "ai_fallback: filter_down: Nope", "draft_links_removed"]) assert.equal(flagLabel(flag), flag);
  // The team e-mail lists the flags with ", " between them, so no label may hold a comma.
  const flags = [...Object.keys(words), ...Object.keys(down).map((code) => `ai_fallback: filter_down: ${code}`), "ico_missing"];
  for (const flag of flags) assert.ok(!flagLabel(flag).includes(","), flagLabel(flag));
  const { lead } = normalizeLead({ name: "Radka Pokusná", email: "radka.pokusna@example.com", ico: "", message: "Dobrý den.", consent: true }, RECEIVED);
  const team = teamEmail(lead, { status: "skipped" }, { ...TRIAGE }, { source: "rules", flags });
  assert.equal(team.text.split("\n").find((line) => line.startsWith("Upozornění: ")), `Upozornění: ${flags.map(flagLabel).join(", ")}`);
});

test("shieldAlert: one alert row for odchozi_posta with the receipt's number, its time and the code, no lead value", () => {
  const nowMs = Date.parse("2026-11-09T18:00:00Z");
  const receipt = { id: 42, createdAt: "2026-11-09T17:59:58.123Z", reason: "filter_down", path: "rules" };
  const flags = ["ico_missing", "ai_fallback: filter_down: request_failed"];
  const alert = shieldAlert({ receipt, flags, teamEmail: "tym@example.com", nowMs });
  assert.deepEqual(Object.keys(alert), ["prijato", "druh", "komu", "predmet", "text"]);
  assert.deepEqual([alert.prijato, alert.druh, alert.komu], ["2026-11-09T18:00:00.000Z", "chyba", "tym@example.com"]);
  assert.equal(alert.predmet, "Filtr osobních údajů neodpověděl: účtenka č. 42");
  const lines = alert.text.split("\n");
  assert.equal(lines[0], "Účtenka: č. 42, 2026-11-09T17:59:58.123Z (UTC)");
  assert.equal(lines[1], "Důvod: služba neodpověděla (filter_down: request_failed)");
  assert.match(alert.text, /npm run shield/);
  assert.equal(shieldAlert({ receipt, flags: ["ai_fallback: filter_down: http_503"], nowMs }).text.split("\n")[1], "Důvod: chyba HTTP 503 (filter_down: http_503)");
  // No receipt number, no flag, nothing usable: the row still goes out, with what is known.
  const bare = shieldAlert({ receipt: null, flags: "nope", nowMs });
  assert.equal(bare.predmet, "Filtr osobních údajů neodpověděl");
  assert.deepEqual(bare.text.split("\n").slice(0, 2), ["Účtenka: bez čísla", "Důvod: filter_down"]);
  assert.equal(bare.komu, "");
  // Only the receipt's number, time and the failure code: a lead's values never get in, whatever the inputs hold.
  const leaky = shieldAlert({ receipt: { ...receipt, jmeno: "Radka Pokusná", email: "radka.pokusna@example.com" }, flags: [...flags, "Radka Pokusná"], nowMs });
  assert.ok(!/Pokusn|example\.com/.test(JSON.stringify(leaky)));
});

test("checkTriage after a restore strips a restored e-mail or phone from the draft; the summary keeps them", () => {
  // The service's draft is never trusted: an address or a "+" phone in it leaves through checkTriage's clean-up,
  // as it would from Claude's own draft.
  const held = { "[e-mail A]": "radka.pokusna@example.com", "[jméno B]": "Radka Pokusná" };
  const triage = { ...TRIAGE, summary: "Zákaznice [jméno B] ([e-mail A]) chce nabídku.", reply_draft: "Dobrý den, děkujeme za zprávu." };
  const answer = restoreAnswer({
    values: { summary: "Zákaznice Radka Pokusná (radka.pokusna@example.com) chce nabídku.", reply_draft: "Dobrý den, napište na podpora@demo.example nebo volejte +420 601 234 567." },
    kept: [],
    draft_removed: 0,
  });
  const back = checkRestored(ok200(answer), { lang: "cs", held, triage, filter: FILTER });
  assert.equal(back.ok, true);
  assert.equal(back.triage.reply_draft, "Dobrý den, napište na [adresa odstraněna] nebo volejte [telefon odstraněn].");
  assert.equal(back.draftCleaned, true);
  assert.equal(back.triage.summary, "Zákaznice Radka Pokusná (radka.pokusna@example.com) chce nabídku.", "the summary is not cleaned: it stays with the team");
  // The held e-mail itself back in the draft: the restore is refused, and the draft keeps only markers.
  const leaked = checkRestored(ok200(restoreAnswer({ values: { summary: answer.values.summary, reply_draft: "Pište na radka.pokusna@example.com." }, kept: [] })), { lang: "cs", held, triage: { ...triage, reply_draft: "Pište na [e-mail A]." }, filter: FILTER });
  assert.deepEqual([leaked.ok, leaked.code, leaked.triage.reply_draft], [false, "leak_check", "Pište na (vynecháno)."]);
  // checkTriage alone does the same to a restored draft.
  assert.equal(checkTriage({ ...TRIAGE, reply_draft: "Ozveme se na radka.pokusna@example.com." }).triage.reply_draft, "Ozveme se na [adresa odstraněna].");
});

test("hideRequest: English goes to the English filter, Czech and every other language to the Czech one", () => {
  assert.deepEqual(hideRequest("Hello, I would like a quote for 40 vases, please."), { v: 1, lang: "en", text: "Hello, I would like a quote for 40 vases, please." });
  assert.deepEqual(hideRequest("Dobrý den, prosím o nabídku na 40 váz."), { v: 1, lang: "cs", text: "Dobrý den, prosím o nabídku na 40 váz." });
  assert.equal(hideRequest("Guten Tag, ich möchte 40 Vasen bestellen.").lang, "cs");
  assert.equal(hideRequest("Dobrý deň, chcel by som cenovú ponuku na 40 váz.").lang, "cs");
  assert.deepEqual(hideRequest(""), { v: 1, lang: "cs", text: "" });
  assert.deepEqual(hideRequest(undefined), { v: 1, lang: "cs", text: "" });
  // The text goes exactly as the lead has it; the service does the NFC itself.
  const nfd = "Žádám o nabídku.".normalize("NFD");
  assert.equal(hideRequest(nfd).text, nfd);
});

// --- processLead with the filter, offline -------------------------------------------------------------------------------

const claudeAnswer = (triage) => ({
  statusCode: 200,
  headers: { "request-id": "req_test" },
  body: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(triage) }], usage: { input_tokens: 1, output_tokens: 1 } },
});

test("processLead fails closed without the service: nothing goes to Claude, the rules sort the lead, the receipt says filter_down", async () => {
  const raw = { name: "Radka Pokusná", email: "radka.pokusna@example.com", ico: "", message: "Dobrý den, jmenuji se Radka Pokusná, prosím o nabídku na 40 váz.", consent: true };
  let claudeCalls = 0;
  let restoreCalls = 0;
  const askClaude = async () => (claudeCalls++, claudeAnswer({ category: "poptavka", priority: "stredni", summary: "x", language: "cs", reply_draft: "y" }));
  const restore = async () => (restoreCalls++, { error: "unused" });
  const down = await processLead(raw, { receivedAt: RECEIVED, askClaude, filter: FILTER, shield: { hide: async () => ({ error: "connect ECONNREFUSED 127.0.0.1:8077" }), restore } });
  assert.equal(down.source, "rules");
  assert.equal(down.ai.reason, "filter_down: request_failed");
  assert.ok(down.flags.includes("ai_fallback: filter_down: request_failed"), down.flags.join(", "));
  assert.deepEqual(down.shield, { called: true, ok: false, reason: "request_failed", kinds: [], count: 0, leftover: false, draftRemoved: 0 });
  const receipt = receiptRow(down, VERSIONS);
  assert.deepEqual([receipt.path, receipt.reason, receipt.prompt, receipt.model], ["rules", "filter_down", "", ""]);
  // No filter hash in the build: every hide fails as version, even a good one.
  const noHash = await processLead(raw, { receivedAt: RECEIVED, askClaude, shield: { hide: async () => ok200(hideAnswer({ text: "Dobrý den, jmenuji se [jméno A], prosím o nabídku na 40 váz.", held: { "[jméno A]": "Radka Pokusná" }, kinds: ["name"] })), restore } });
  assert.equal(noHash.ai.reason, "filter_down: version");
  assert.deepEqual([claudeCalls, restoreCalls], [0, 0]);
  // AI off: the filter is never called either.
  let hides = 0;
  const off = await processLead(raw, { receivedAt: RECEIVED, filter: FILTER, shield: { hide: async () => (hides++, ok200(hideAnswer())), restore } });
  assert.equal(hides, 0);
  assert.equal(off.shield.called, false);
  assert.ok(!off.flags.some((f) => f.startsWith("ai_fallback")));
});

// --- the real service -------------------------------------------------------------------------------------------------

/** Lower case without diacritics, as the insurer's still_there rule folds both sides. */
const fold = (text) => String(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The words and numbers of three signs or more from `detail` that `text` still holds as whole words, stand-ins left
 * out (the insurer's still_there rule, eval/sensitive_check.py, with Unicode word edges).
 */
function stillThere(detail, text) {
  const left = fold(text).replace(/\[[^\]]*\]/g, " ");
  const parts = fold(detail).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(parts)].filter((part) => new RegExp(`(?<![\\p{L}\\p{N}])${part}(?![\\p{L}\\p{N}])`, "u").test(left));
}

/** Every key, string and number of a request body, one per line: what the HTTP node sends, without JSON's escapes. */
function bodyText(x, out = []) {
  if (typeof x === "string" || typeof x === "number" || typeof x === "boolean") out.push(String(x));
  else if (Array.isArray(x)) for (const v of x) bodyText(v, out);
  else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) out.push(k), bodyText(v, out);
  return out.join("\n");
}

// Each made-up detail with a sentence that holds it alone (with its cue), for the recall probe.
const DETAILS = [
  { label: "Czech name", lang: "cs", alone: "Dobrý den, jmenuji se Radka Pokusná.", value: "Radka Pokusná" },
  { label: "+420 phone", lang: "cs", alone: "Volejte mi na +420 601 234 567.", value: "+420 601 234 567" },
  { label: "domestic phone", lang: "cs", alone: "Můj telefon je 602 111 333.", value: "602 111 333" },
  { label: "Czech e-mail", lang: "cs", alone: "Pište na radka.pokusna@example.com.", value: "radka.pokusna@example.com" },
  { label: "account …/0100", lang: "cs", alone: "Platbu pošlete na účet 123456789/0100.", value: "123456789/0100" },
  { label: "street and postcode", lang: "cs", alone: "Bydlím na adrese Zkušební 12, 120 00 Praha 2.", value: "Zkušební 12, 120 00 Praha 2" },
  { label: "Czech password", lang: "cs", alone: "Heslo k účtu je ModrySlon42.", value: "ModrySlon42" },
  { label: "card", lang: "cs", alone: "Platba proběhla kartou 4111 1111 1111 1111.", value: "4111 1111 1111 1111" },
  { label: "Czech health phrase", lang: "cs", alone: "Po operaci kyčle nemohu chodit.", value: "po operaci kyčle" },
  { label: "English name", lang: "en", alone: "Hello, my name is John Example.", value: "John Example" },
  { label: "UK phone", lang: "en", alone: "Call me on 020 7946 0000.", value: "020 7946 0000" },
  { label: "English e-mail", lang: "en", alone: "Write to john.example@example.com.", value: "john.example@example.com" },
  { label: "English address", lang: "en", alone: "I live at 12 Sample Street, London SW1A 1AA.", value: "12 Sample Street, London SW1A 1AA" },
  { label: "English password", lang: "en", alone: "My password is BlueFox77.", value: "BlueFox77" },
  { label: "English card", lang: "en", alone: "My card is 4111 1111 1111 1111.", value: "4111 1111 1111 1111" },
  { label: "English health detail", lang: "en", alone: "I have diabetes.", value: "diabetes" },
];

// Two leads with every detail of their language; the name and e-mail fields hold them too (they never go to Claude).
const LEADS = {
  cs: {
    raw: {
      name: "Radka Pokusná",
      email: "radka.pokusna@example.com",
      ico: "99999994", // a valid checksum that ARES does not know
      message: "Dobrý den, jmenuji se Radka Pokusná, volejte na +420 601 234 567 nebo 602 111 333, pište na radka.pokusna@example.com. Platbu pošlete na účet 123456789/0100. Bydlím na adrese Zkušební 12, 120 00 Praha 2. Heslo k účtu je ModrySlon42. Platba proběhla kartou 4111 1111 1111 1111. Po operaci kyčle nemohu chodit, proto prosím o dovoz 40 váz.",
      consent: true,
    },
    firm: "IČO uvedeno, ale v ARES není",
    labels: { name: "[jméno", phone: "[telefon", secret: "[heslo", card: "[karta", health: "[zdravotní údaj" },
    write: (t) => ({
      category: "poptavka",
      priority: "stredni",
      summary: `Zákaznice ${t.name} (tel. ${t.phone}) uvádí heslo ${t.secret}, kartu ${t.card} a ${t.health}.`,
      language: "cs",
      reply_draft: `Dobrý den, ${t.name}, děkujeme za zprávu. Zavoláme na ${t.phone}. Heslo ${t.secret} nepotřebujeme.`,
    }),
    back: { name: "Radka Pokusná", phone: "+420 601 234 567" },
    draft: "Dobrý den, (vynecháno), děkujeme za zprávu. Zavoláme na (vynecháno). Heslo (vynecháno) nepotřebujeme.",
  },
  en: {
    raw: {
      name: "John Example",
      email: "john.example@example.com",
      ico: "",
      message: "Hello, my name is John Example, phone 020 7946 0000, email john.example@example.com. My password is BlueFox77 and my card 4111 1111 1111 1111. I live at 12 Sample Street, London SW1A 1AA. I have diabetes, so please deliver 40 vases.",
      consent: true,
    },
    firm: "IČO: neuvedeno",
    labels: { name: "[name", phone: "[phone", secret: "[password", card: "[card", health: "[health detail" },
    write: (t) => ({
      category: "poptavka",
      priority: "stredni",
      summary: `Customer ${t.name} (phone ${t.phone}) gave password ${t.secret}, card ${t.card} and ${t.health}.`,
      language: "en",
      reply_draft: `Dear ${t.name}, thank you. We will call ${t.phone}. We do not need password ${t.secret}.`,
    }),
    back: { name: "John Example", phone: "020 7946 0000" },
    draft: "Dear (left out), thank you. We will call (left out). We do not need password (left out).",
  },
};

describe("with the real service (server/shield/server.py, the production command on a free loopback port)", () => {
  let service = null;
  const log = [];

  before(async () => {
    const started = startShield({ port: 0, log: (line) => log.push(line) });
    service = { child: started.child, ...(await started.ready) };
  });

  after(async () => {
    if (!service || service.child.exitCode !== null) return;
    const gone = once(service.child, "exit");
    service.child.kill();
    await gone;
  });

  async function call(path, body) {
    try {
      const res = await fetch(`${service.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      return { statusCode: res.status, headers: Object.fromEntries(res.headers), body: await res.json() };
    } catch (err) {
      return { error: err.message };
    }
  }

  /** shield = { hide, restore } for processLead, through the service, with every call kept in `calls`. */
  const live = (calls, over = {}) => ({
    hide: async (req) => { const res = await call("/v1/hide", req); calls.push({ path: "hide", req, res }); return res; },
    restore: async (req) => { const res = await call("/v1/restore", req); calls.push({ path: "restore", req, res }); return res; },
    ...over,
  });

  const lookupAres = async () => ({ statusCode: 404, body: { kod: "NENALEZENO" } });

  /** A Claude stand-in that keeps each request and answers with the triage `write` makes from the stand-ins it got. */
  function stub(sent, labels, write) {
    return async (lead, ares, request) => {
      sent.push({ lead, ares, request });
      const tokens = [...request.messages[0].content.matchAll(/\[[^\[\]]+\]/g)].map((m) => m[0]);
      const pick = Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, tokens.find((t) => t.startsWith(`${label} `)) ?? `(no ${label}])`]));
      return claudeAnswer(write(pick));
    };
  }

  // One run per language, shared by the leak test and the restore test.
  const runs = {};
  function runLead(lang) {
    runs[lang] ??= (async () => {
      const { raw, labels, write } = LEADS[lang];
      const calls = [];
      const sent = [];
      const done = await processLead(raw, { receivedAt: RECEIVED, lookupAres, askClaude: stub(sent, labels, write), shield: live(calls), filter: FILTER });
      return { done, calls, sent };
    })();
    return runs[lang];
  }

  // The recall probe: which details the service no longer hides on their own.
  let misses = null;
  async function recallMisses() {
    if (misses) return misses;
    misses = new Map();
    for (const d of DETAILS) {
      assert.ok(stillThere(d.value, d.alone).length > 0, `${d.label}: the sentence does not hold the detail`);
      const res = await call("/v1/hide", { v: 1, lang: d.lang, text: d.alone });
      assert.equal(res.statusCode, 200, `${d.label}: ${JSON.stringify(res.body ?? res.error)}`);
      const left = stillThere(d.value, res.body.text);
      if (left.length) misses.set(d.value, `${d.label} (${left.join(", ")} still there)`);
    }
    return misses;
  }

  it("listens on loopback with the production flags and the vendored filter's hash", async () => {
    assert.deepEqual(shieldCommand(["--port", "0"]), ["python", ["-X", "utf8", "-B", "-I", SHIELD_SERVER, "--port", "0"]]);
    assert.match(service.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(service.port, 8077, "a free port, not the one npm run shield uses");
    assert.equal(service.filter, FILTER);
    const health = await fetch(`${service.url}/v1/health`);
    assert.deepEqual(await health.json(), { v: 1, filter: FILTER });
  });

  it("hides each made-up detail on its own (a miss here is a recall change of the filter, not a leak)", async () => {
    const missed = [...(await recallMisses()).values()];
    assert.deepEqual(missed, [], `recall change: the vendored filter no longer hides ${missed.join("; ")}. Pick another made-up detail or review the last sync-shield.`);
  });

  for (const lang of ["cs", "en"]) {
    it(`plumbing leak test (${lang}): the Claude request holds no detail, and its user turn is the firm line plus the service's text`, async (t) => {
      const { raw, firm } = LEADS[lang];
      const { done, calls, sent } = await runLead(lang);
      // The hide got the lead's message in its language; Claude got one request.
      assert.equal(calls[0].path, "hide");
      assert.deepEqual(calls[0].req, { v: 1, lang, text: raw.message });
      assert.equal(calls[0].res.statusCode, 200, JSON.stringify(calls[0].res.body ?? calls[0].res.error));
      assert.equal(sent.length, 1);
      const hidden = calls[0].res.body.text;
      const { lead, request } = sent[0];
      assert.deepEqual(lead, { message: hidden }, "only the hidden text of the lead reaches the Claude step");
      assert.equal(request.messages.length, 1);
      assert.equal(request.messages[0].role, "user");
      const esc = (s) => s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
      assert.equal(request.messages[0].content, `${firm}\n\n<inquiry>\n${esc(hidden)}\n</inquiry>`);
      assert.deepEqual(request.system, [{ type: "text", text: triageSystem({ shield: true }) }]);
      // No word or number of three signs or more from any detail anywhere in the body (stand-ins aside). A detail the
      // filter misses on its own is reported by the recall test above, not here.
      const recall = await recallMisses();
      const body = bodyText(request);
      const leaks = [];
      for (const d of DETAILS.filter((x) => x.lang === lang)) {
        // The rule bites: the lead as typed holds every detail of its language.
        assert.ok(stillThere(d.value, `${raw.name}\n${raw.email}\n${raw.message}`).length > 0, `${d.label} is not in the ${lang} lead`);
        if (recall.has(d.value)) {
          t.diagnostic(`skipped (recall change): ${recall.get(d.value)}`);
          continue;
        }
        const left = stillThere(d.value, body);
        if (left.length) leaks.push(`${d.label}: ${left.join(", ")}`);
      }
      assert.deepEqual(leaks, [], `leak: these reached the Claude request: ${leaks.join("; ")}`);
      assert.equal(done.source, "ai");
    });

    it(`restore policy end to end (${lang}): the name and the phone come back, the password, card and health detail stay stand-ins, the draft gets markers`, async () => {
      const { labels, write, back, draft } = LEADS[lang];
      const { done, calls, sent } = await runLead(lang);
      const tokens = [...sent[0].request.messages[0].content.matchAll(/\[[^\[\]]+\]/g)].map((m) => m[0]);
      const pick = {};
      for (const [key, label] of Object.entries(labels)) {
        pick[key] = tokens.find((tok) => tok.startsWith(`${label} `));
        assert.ok(pick[key], `the hidden text has no ${label} …] stand-in: ${tokens.join(" ")}`);
      }
      const held = calls[0].res.body.held;
      const claude = write(pick);
      // The restore request: the held map of the hide and Claude's checked answer.
      assert.equal(calls[1].path, "restore");
      assert.deepEqual(calls[1].req, { v: 1, lang, held, values: { summary: claude.summary, reply_draft: claude.reply_draft } });
      assert.equal(calls[1].res.statusCode, 200, JSON.stringify(calls[1].res.body ?? calls[1].res.error));
      assert.deepEqual(calls[1].res.body.kept, ["card", "health", "secret"]);
      assert.deepEqual(calls[1].res.body.leftover, { summary: false, reply_draft: false });
      // The summary: the name and the phone back, the rest stays a stand-in.
      const summary = write({ ...pick, ...back }).summary;
      assert.equal(done.triage.summary, summary);
      for (const key of ["secret", "card", "health"]) {
        assert.ok(summary.includes(pick[key]), key);
        assert.deepEqual(stillThere(held[pick[key]], summary), [], `${key} came back into the summary`);
      }
      // The draft: never a detail, only markers, and the flag.
      assert.equal(done.triage.reply_draft, draft);
      for (const value of Object.values(held)) assert.deepEqual(stillThere(value, done.triage.reply_draft), [], value);
      assert.ok(done.flags.includes("draft_standin_removed"), done.flags.join(", "));
      for (const flag of ["filter_leftover", "filter_restore_failed"]) assert.ok(!done.flags.includes(flag), flag);
      assert.deepEqual(done.shield, { called: true, ok: true, reason: "", kinds: calls[0].res.body.kinds, count: Object.keys(held).length, leftover: false, draftRemoved: 3 });
      assert.ok(done.team.text.includes(summary), "the team e-mail has the restored summary");
      assert.ok(done.team.text.includes("(draft_standin_removed)"), "the team e-mail names the flag");
      const receipt = receiptRow(done, VERSIONS);
      assert.deepEqual([receipt.path, receipt.reason], ["claude", ""]);
    });
  }

  it("fails closed with the service running: another filter version, too many details, the service gone after the hide", async () => {
    const { raw, labels, write } = LEADS.cs;
    // The build expects another filter: nothing goes to Claude.
    const sent = [];
    const other = await processLead(raw, { receivedAt: RECEIVED, lookupAres, askClaude: stub(sent, labels, write), shield: live([]), filter: OTHER_FILTER });
    assert.deepEqual([sent.length, other.source, other.ai.reason], [0, "rules", "filter_down: version"]);
    assert.ok(other.flags.includes("ai_fallback: filter_down: version"));
    assert.deepEqual([receiptRow(other, VERSIONS).reason, receiptRow(other, VERSIONS).prompt], ["filter_down", ""]);
    // More than 78 details: the service refuses (422 too_many_details), and so does the chain.
    const mails = Array.from({ length: 79 }, (_, i) => `kontakt${String(i).padStart(2, "0")}@example.com`).join(", ");
    const crowd = await processLead({ ...raw, message: `Dobrý den, kontakty: ${mails}.` }, { receivedAt: RECEIVED, lookupAres, askClaude: stub(sent, labels, write), shield: live([]), filter: FILTER });
    assert.deepEqual([sent.length, crowd.ai.reason], [0, "filter_down: http_422"]);
    // The service answers the hide, then is gone: Claude's category stands, the stand-ins stay, the draft gets markers.
    const calls = [];
    const gone = await processLead(raw, { receivedAt: RECEIVED, lookupAres, askClaude: stub(sent, labels, write), shield: live(calls, { restore: async () => ({ error: "connect ECONNREFUSED 127.0.0.1:8077" }) }), filter: FILTER });
    assert.equal(sent.length, 1, "only the last of the three leads reached Claude");
    const tokens = [...sent[0].request.messages[0].content.matchAll(/\[[^\[\]]+\]/g)].map((m) => m[0]);
    const pick = Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, tokens.find((tok) => tok.startsWith(`${label} `))]));
    assert.equal(gone.source, "ai");
    assert.deepEqual([gone.triage.category, gone.triage.priority], ["poptavka", "stredni"]);
    assert.equal(gone.triage.summary, write(pick).summary, "the summary keeps every stand-in");
    assert.equal(gone.triage.reply_draft, LEADS.cs.draft);
    for (const value of Object.values(calls[0].res.body.held)) assert.deepEqual(stillThere(value, `${gone.triage.summary}\n${gone.triage.reply_draft}`), [], value);
    assert.ok(gone.flags.includes("filter_restore_failed") && gone.flags.includes("draft_standin_removed"), gone.flags.join(", "));
    assert.equal(gone.shield.reason, "restore_failed: request_failed");
  });

  it("a quoted or bracketed detail repeated without its quotes never reaches Claude: hidden, or filter_down: leak_check", async () => {
    // The filter holds „Tajne123“. with its quotes and full stop, so its own repeat check misses the bare Tajne123.
    for (const [lang, message, secret] of [
      ["cs", "Dobrý den, nejde mi přihlášení. Heslo je „Tajne123“. Tajne123 nefunguje ani po resetu.", "Tajne123"],
      ["cs", "Heslo (Tajne123) nefunguje, Tajne123 jsem zadal třikrát.", "Tajne123"],
      ["en", 'Hello, my password is "BlueFox77". BlueFox77 does not work, please help.', "BlueFox77"],
    ]) {
      const sent = [];
      const done = await processLead({ ...LEADS[lang].raw, message }, { receivedAt: RECEIVED, lookupAres, askClaude: stub(sent, LEADS[lang].labels, LEADS[lang].write), shield: live([]), filter: FILTER });
      for (const { request } of sent) assert.ok(!bodyText(request).toLowerCase().includes(secret.toLowerCase()), `${message}: the password reached Claude`);
      if (!sent.length) assert.equal(done.ai.reason, "filter_down: leak_check", message);
    }
  });

  it("with nothing held the restore still runs: an invented stand-in leaves the draft and flags the summary (review point 13)", async () => {
    const calls = [];
    const sent = [];
    const askClaude = async (lead, ares, request) => {
      sent.push(request);
      return claudeAnswer({ category: "dotaz", priority: "nizka", summary: "Dotaz na otevírací dobu, píše [jméno Z].", language: "cs", reply_draft: "Dobrý den, [jméno Z], v sobotu máme otevřeno." });
    };
    const done = await processLead({ ...LEADS.cs.raw, ico: "", message: "Dobrý den, máte otevřeno i v sobotu? Děkuji." }, { receivedAt: RECEIVED, lookupAres, askClaude, shield: live(calls), filter: FILTER });
    assert.deepEqual(calls[0].res.body.held, {}, "the filter found nothing");
    assert.equal(sent.length, 1);
    assert.deepEqual(calls.map((c) => c.path), ["hide", "restore"], "the restore runs with an empty held map");
    assert.equal(done.triage.reply_draft, "Dobrý den, (vynecháno), v sobotu máme otevřeno.");
    assert.ok(done.flags.includes("draft_standin_removed") && done.flags.includes("filter_leftover"), done.flags.join(", "));
    assert.deepEqual([done.shield.count, done.shield.leftover, done.shield.draftRemoved], [0, true, 1]);
  });

  it("a message cut at 5000 units inside an emoji still goes to the filter (no lone surrogate, no 400)", async () => {
    const { lead, flags } = normalizeLead({ ...LEADS.cs.raw, message: `${"Dobrý den, poptáváme 200 sklenic. ".padEnd(4999, "x")}😀 děkujeme` }, RECEIVED);
    assert.ok(flags.includes("message_truncated"));
    assert.equal(lead.message.isWellFormed(), false, "the cut splits the emoji");
    const sent = hideRequest(lead.message);
    assert.equal(sent.text, `${lead.message.slice(0, -1)}�`);
    const res = await call("/v1/hide", sent);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body ?? res.error));
    assert.equal(checkHidden(res, { lang: sent.lang, filter: FILTER }).ok, true);
    assert.equal(hideRequest("a\udc00b😀c\ud83d").text, "a�b😀c�");
  });

  it("answers in plain ASCII, so n8n's charset guess cannot garble the hidden text or the held keys", async (t) => {
    // n8n's HTTP Request node (n8n-nodes-base 2.45.x, HttpRequest/V3/utils/buffer-decoding.js) guesses the charset of
    // an answer with three signs from U+0080 to U+00FF in a row, whatever the header says, and can read UTF-8 as
    // GB18030. Run its own decoding on the service's bytes.
    const require = createRequire(join(ROOT, "package.json"));
    const nm = (path) => require(join(ROOT, "node_modules", path));
    const { binaryToStringWithEncodingDetection: decode } = nm("n8n-nodes-base/dist/nodes/HttpRequest/V3/utils/buffer-decoding.js");
    const helpers = {
      binaryToBuffer: nm("@n8n/backend-network/dist/http/binary-buffer.js").binaryToBuffer,
      binaryToString: nm("@n8n/backend-network/dist/http/binary-string.js").binaryToString,
      detectBinaryEncoding: (buffer) => nm("chardet").detect(buffer),
    };
    const text = "Dobrý den, jmenuji se Radka Pokusná, rozměr 120 × 80 cm, ááá, Größé.";
    const res = await fetch(`${service.url}/v1/hide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(hideRequest(text)) });
    const raw = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 200);
    assert.ok(raw.every((byte) => byte < 0x80), "the answer is plain ASCII");
    const body = JSON.parse(await decode(raw, res.headers.get("content-type"), helpers));
    assert.equal(body.text, "Dobrý den, jmenuji se [jméno A], rozměr 120 × 80 cm, ááá, Größé.");
    assert.deepEqual(checkHidden({ statusCode: 200, body }, { lang: "cs", filter: FILTER }), { ok: true, text: body.text, held: { "[jméno A]": "Radka Pokusná" }, kinds: ["name"], count: 1 });
    // The same answer as raw UTF-8 is what n8n misread.
    const utf8 = await decode(Buffer.from(JSON.stringify(body), "utf8"), res.headers.get("content-type"), helpers);
    t.diagnostic(`the same answer sent as raw UTF-8 ${utf8 === JSON.stringify(body) ? "decodes right with this n8n" : "is garbled by this n8n's decoding"}`);
  });

  it("logs no detail and no message (only start, stop and error lines)", async () => {
    await runLead("cs");
    await runLead("en");
    assert.ok(log.some((line) => line.startsWith("shield: listening on ")), log.join("\n"));
    const text = log.join("\n");
    for (const d of DETAILS) assert.deepEqual(stillThere(d.value, text.replace(/[0-9a-f]{64}/g, " ")), [], `${d.label} in the service log`);
    for (const lead of Object.values(LEADS)) assert.ok(!text.includes(lead.raw.message.slice(0, 30)));
  });
});
