import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeLead } from "../../src/logic/normalize.js";
import { finishLead } from "../../src/logic/pipeline.js";
import { visitorPage } from "../../src/logic/visitor.js";
import { claudeHeaders } from "../../src/logic/claude.js";
import { receiptRow } from "../../src/logic/receipt.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sanitizeHtml, handleNewlines } = require("n8n-nodes-base/dist/nodes/Form/utils/utils.js");

// The public demo: a form with no contact fields, the result page shown to the visitor, Haiku without fallbacks.

const NOW = "2026-11-02T10:00:00.000Z";
const SKIPPED = { status: "skipped", firm: "", seat: "", person: false, liquidation: false };

test("public form: no name or e-mail kept or required, an empty message is an error", () => {
  const ok = normalizeLead({ name: "Jana", email: "jana@firma.cz", message: "Kolik stojí doprava?", consent: ["ano"] }, NOW, { contact: false });
  assert.equal(ok.lead.name, "");
  assert.equal(ok.lead.email, "");
  assert.deepEqual(ok.errors, []);
  assert.ok(!ok.flags.includes("name_missing"));

  const empty = normalizeLead({ message: "   ", consent: ["ano"] }, NOW, { contact: false });
  assert.deepEqual(empty.errors, ["message_missing"]);
  assert.ok(!empty.flags.includes("message_empty"));

  const noConsent = normalizeLead({ message: "Dobrý den" }, NOW, { contact: false });
  assert.deepEqual(noConsent.errors, ["consent_missing"]);

  // The normal form still requires the e-mail.
  assert.deepEqual(normalizeLead({ message: "x", consent: true }, NOW).errors, ["email_missing"]);

  // A long IČO field is cut before it is stored (it would be stored twice), and stays flagged invalid.
  const stuffed = normalizeLead({ message: "Dobrý den", ico: "x".repeat(30000), consent: ["ano"] }, NOW, { contact: false });
  assert.ok(stuffed.lead.ico.length <= 32, String(stuffed.lead.ico.length));
  assert.ok(stuffed.flags.includes("ico_invalid"));
  assert.equal(normalizeLead({ message: "x", ico: "IČO: CZ 270 82 440", consent: ["ano"] }, NOW, { contact: false }).lead.ico, "27082440");
  // Spaces count only after cleaning, so a padded IČO is not cut into a different one.
  const padded = normalizeLead({ message: "x", ico: "IČO:" + " ".repeat(26) + "27082440", consent: ["ano"] }, NOW, { contact: false });
  assert.equal(padded.lead.ico, "27082440");
  assert.ok(!padded.flags.includes("ico_invalid"));
});

test("a lead without an e-mail gets no customer e-mail; the team summary is still stored", () => {
  const { lead, flags } = normalizeLead({ message: "Dobrý den, poptáváme 200 sklenic s logem. Jaká je cena?", consent: ["ano"] }, NOW, { contact: false });
  const result = finishLead({ lead, flags, ares: SKIPPED });
  assert.equal(result.customer, null);
  assert.ok(result.team);
  assert.equal(result.outbox.length, 1);
  assert.equal(result.outbox[0].druh, "tým");
  assert.match(result.team.subject, /web bez kontaktu/);
});

test("the public demo stores a sole trader without the name and seat from ARES", () => {
  const { lead, flags } = normalizeLead({ message: "Dobrý den, poptávám 3 vázy.", ico: "12345678", consent: ["ano"] }, NOW, { contact: false });
  const person = { status: "found", firm: "Jan Novák", seat: "Dlouhá 1, Praha", person: true, liquidation: false, legalForm: "101" };
  const hidden = finishLead({ lead, flags, ares: person }, { hidePersons: true });
  assert.equal(hidden.ares.firm, "podnikající fyzická osoba");
  assert.equal(hidden.ares.seat, "");
  assert.ok(!JSON.stringify(hidden).includes("Jan Novák"));
  assert.ok(!JSON.stringify(hidden).includes("Dlouhá"));
  // A company keeps its name; the normal build keeps a sole trader's too (the team needs it).
  const firm = { ...person, firm: "Sklo a.s.", person: false };
  assert.equal(finishLead({ lead, flags, ares: firm }, { hidePersons: true }).ares.firm, "Sklo a.s.");
  assert.equal(finishLead({ lead, flags, ares: person }).ares.firm, "Jan Novák");
});

test("result page: AI and visitor text is escaped, so no markup reaches n8n's page", () => {
  const evil = '<img src=x onerror="alert(1)"><a href="https://evil.example">klik</a>';
  const page = visitorPage({
    rejected: false,
    triage: { category: "dotaz", priority: "nizka", summary: evil, language: "cs", reply_draft: `Dobrý den ${evil}` },
    ares: SKIPPED,
    source: "ai",
    ai: { model: "claude-haiku-5-5" },
  });
  assert.equal(page.title, "Roztříděno: dotaz, priorita nízká");
  // The only links are the page's own: the privacy notice and "send another message".
  assert.ok(!/<img|<a /i.test(page.message.replace(/<a href="\/(?:soukromi|form\/poptavka)">/g, "")), page.message);
  assert.ok(page.message.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.ok(page.message.includes("Claude (claude-haiku-5-5)"));
  // The page's own labels stay markup (src/nodes/visitor.css styles them by element), and nothing outside the draft's
  // pre breaks a line: n8n shows the message in a white-space: pre-line paragraph.
  assert.ok(page.message.includes("<th>Shrnutí<span>summary</span></th>"));
  assert.ok(!page.message.replace(/<pre>[\s\S]*?<\/pre>/g, "").includes("\n"));
  assert.ok(page.message.includes('<a href="/form/poptavka">'));
});

test("result page: spam shows no draft, rules are named, a sole trader's seat is not shown", () => {
  const spam = visitorPage({
    rejected: false,
    triage: { category: "spam", priority: "nizka", summary: "Reklama", language: "en", reply_draft: "" },
    ares: SKIPPED,
    source: "rules",
  });
  assert.ok(!spam.message.includes("Návrh odpovědi"));
  assert.ok(spam.message.includes("pevná pravidla, tentokrát bez AI"));
  // The rules have no summary, so the row says what it shows.
  assert.ok(spam.message.includes("<th>Začátek zprávy<span>start of the message</span></th>"));
  assert.ok(spam.message.includes("bez IČO (no company ID given)"));

  const person = visitorPage({
    rejected: false,
    triage: { category: "poptavka", priority: "stredni", summary: "Poptávka", language: "cs", reply_draft: "Děkujeme" },
    ares: { status: "found", firm: "Jan Novák", seat: "Dlouhá 1, Praha", person: true, liquidation: false },
    source: "rules",
  });
  assert.ok(person.message.includes("podnikající fyzická osoba"));
  assert.ok(!person.message.includes("Jan Novák"));
  assert.ok(!person.message.includes("Dlouhá"));
});

test("result page: a rejected lead says why, escaped; unknown codes pass through", () => {
  const page = visitorPage({ rejected: true, errors: ["message_missing", "<x>"] });
  assert.equal(page.title, "Zprávu se nepodařilo zpracovat");
  assert.ok(page.message.includes("Zpráva je prázdná."));
  assert.ok(page.message.includes("&lt;x&gt;"));
  assert.ok(page.message.includes('<a href="/form/poptavka">Zpět na formulář <i>Back to the form</i></a>'));
  assert.equal(visitorPage(null).title, "Zprávu se nepodařilo zpracovat");
});

test("result page through n8n's own sanitiser: every field hostile, only the page's links survive, C:\\new stays", () => {
  const evil = '<img src=x onerror="alert(1)"><iframe src="https://evil.example"></iframe><a href="https://evil.example">klik</a>';
  const page = visitorPage({
    rejected: false,
    triage: { category: "poptavka", priority: "vysoka", summary: `C:\\new ${evil}`, language: evil, reply_draft: `Dobrý den, C:\\new ${evil}` },
    ares: { status: "found", firm: evil, seat: evil, person: false, liquidation: false },
    source: "ai",
    ai: { model: evil },
  });
  // What n8n does to the message before it renders it (Form node, completion page).
  const html = handleNewlines(sanitizeHtml(page.message));
  assert.ok(!/<img|<iframe/i.test(html), html);
  assert.deepEqual([...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]), ['<a href="/soukromi">', '<a href="/form/poptavka">']);
  // A typed backslash-n is shown as typed, in the summary and in the draft, not turned into a line break.
  const text = html.replace(/<[^>]*>/g, "");
  assert.equal(text.split("C:\\new").length - 1, 2, text);
  for (const firm of [{ status: "closed", firm: "Sklo a.s.", seat: "Praha" }, { status: "found", person: true, liquidation: true }]) {
    const m = visitorPage({ rejected: false, triage: { category: "dotaz", priority: "nizka", summary: "x", language: "cs", reply_draft: "x" }, ares: firm, source: "rules" }).message;
    assert.ok(m.includes(firm.person ? "podnikající fyzická osoba (sole trader), v likvidaci (in liquidation)" : "Sklo a.s., Praha (zanikla, dissolved)"), m);
  }
});

test("Haiku runs without the server-side fallback: no beta header", () => {
  assert.ok(!("anthropic-beta" in claudeHeaders({ fallbacks: false })));
});

// The decision box (DESIGN-RECEIPTS.md section 10): the stored receipt row, with the number and time n8n gave it.
const P = "e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f";
const W = "151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449";
const VERSIONS = { prompt: P, workflow: W };
const MESSAGE = "Dobrý den, poptáváme 200 sklenic s logem pro Jan Novák s.r.o. <b>hned</b>";

function storedLead(ai, extraFlags = []) {
  const { lead, flags } = normalizeLead({ message: MESSAGE, ico: "27082440", consent: ["ano"] }, NOW, { contact: false });
  const ares = { status: "found", firm: "Jan Novák s.r.o.", seat: "Dlouhá 1, Praha", person: false, liquidation: false };
  const result = finishLead({ lead, flags: [...flags, ...extraFlags], ares, ai }, { hidePersons: true });
  const receipt = { ...receiptRow(result, VERSIONS), id: 17, createdAt: "2026-11-04T17:03:12.512Z", updatedAt: "2026-11-04T17:03:12.512Z" };
  return { result, receipt, page: visitorPage(result, receipt) };
}
const AI_OK = { ok: true, triage: { category: "poptavka", priority: "vysoka", summary: "Poptávka 200 sklenic", language: "cs", reply_draft: "Dobrý den" }, model: "claude-haiku-5-5", fallbackRan: false };
const boxOf = (message) => message.slice(message.indexOf("<h2>Rozhodnutí"));

test("decision box, Claude: number and UTC time, model, prompt and workflow versions, link to /overeni", () => {
  const { page } = storedLead(AI_OK);
  const box = boxOf(page.message);
  assert.ok(box.startsWith("<h2>Rozhodnutí<span>decision</span></h2>"), page.message);
  assert.ok(box.includes("<tr><th>Účtenka<span>receipt</span></th><td>č. 17, 4. 11. 2026 17:03:12 (UTC)</td></tr>"), box);
  assert.ok(box.includes("<th>Třídění<span>sorted by</span></th><td>Claude (claude-haiku-5-5)</td>"));
  assert.ok(!box.includes("Důvod"));
  assert.ok(box.includes(`<td>${P.slice(0, 12)}</td>`));
  assert.ok(box.includes(`<td>${W.slice(0, 12)}</td>`));
  assert.ok(box.includes("<th>Záložní model<span>fallback model</span></th><td>ne (no)</td>"));
  assert.ok(box.includes("Účtenka neobsahuje text zprávy, IČO ani název firmy."));
  assert.ok(box.includes("The receipt holds no message text, IČO or firm name."));
  assert.ok(box.includes('<a href="/overeni#u-2026-11-04-17">Ověřit účtenku <i>Check the receipt</i></a>'));
  // "Třídění" moved from the result table into the box: it is there once.
  assert.equal(page.message.split("<th>Třídění").length - 1, 1);
  // The box sits after the reply draft and before the data notice.
  assert.ok(page.message.indexOf("</pre>") < page.message.indexOf("<h2>Rozhodnutí"));
  assert.ok(page.message.indexOf("<h2>Rozhodnutí") < page.message.indexOf("mažou po 7 dnech"));
  assert.ok(!page.message.replace(/<pre>[\s\S]*?<\/pre>/g, "").includes("\n"));
});

test("decision box, rules: every reason in Czech and English; no prompt version without an AI call", () => {
  const cases = [
    [null, [], "AI je vypnutá (AI is switched off)", false],
    [null, ["ai_daily_cap"], "denní limit volání AI je vyčerpaný (the daily AI limit is used up)", false],
    [{ ok: false, reason: "request_failed: timeout" }, [], "spojení s AI selhalo (the connection to the AI failed)", true],
    [{ ok: false, reason: "http_401 authentication_error" }, [], "chyba služby AI (HTTP 401) (AI service error (HTTP 401))", true],
    [{ ok: false, reason: "refusal cyber" }, [], "AI odpověď odmítla (the AI declined to answer)", true],
    [{ ok: false, reason: "stop_max_tokens" }, [], "odpověď AI byla příliš dlouhá (the AI&#39;s answer was too long)", true],
    [{ ok: false, reason: "stop_pause_turn" }, [], "odpověď AI nebyla dokončená (the AI&#39;s answer was not finished)", true],
    [{ ok: false, reason: "bad_json" }, [], "odpověď AI neměla správný tvar (the AI&#39;s answer had the wrong shape)", true],
    [{ ok: false, reason: "filter_down: request_failed" }, [], "filtr osobních údajů neodpověděl (the personal-data filter did not answer)", false],
    [{ ok: false, reason: "something new" }, [], "jiná chyba AI (another AI error)", true],
  ];
  for (const [ai, flags, label, sent] of cases) {
    const box = boxOf(storedLead(ai, flags).page.message);
    assert.ok(box.includes("<td>pevná pravidla (fixed rules)</td>"), box);
    assert.ok(box.includes(`<th>Důvod<span>why the rules</span></th><td>${label}</td>`), `${label}\n${box}`);
    assert.equal(box.includes(`<td>${P.slice(0, 12)}</td>`), sent, label);
    assert.equal(box.includes("<td>bez volání AI (no AI call)</td>"), !sent, label);
  }
});

test("decision box: spam gets one, a rejected message and a run without a receipt do not", () => {
  const spamLead = normalizeLead({ message: "We offer SEO services, first page of Google! http://a.example http://b.example", consent: ["ano"] }, NOW, { contact: false });
  const spam = finishLead({ lead: spamLead.lead, flags: spamLead.flags, ares: SKIPPED, ai: null });
  const receipt = { ...receiptRow(spam, VERSIONS), id: 3, createdAt: "2026-11-04T08:00:00.000Z" };
  const page = visitorPage(spam, receipt);
  assert.ok(page.message.includes("Spam se jen uloží"));
  assert.ok(page.message.indexOf("Spam se jen uloží") < page.message.indexOf("<h2>Rozhodnutí"));
  assert.ok(page.message.includes("č. 3, 4. 11. 2026 8:00:00 (UTC)"));
  assert.ok(!visitorPage({ rejected: true, errors: ["message_missing"] }, receipt).message.includes("Rozhodnutí"));
  // No receipt (or one with no number or time): the old row stays in the table, no box.
  for (const none of [null, undefined, {}, { ...receipt, id: 0 }, { ...receipt, createdAt: "later" }]) {
    const m = visitorPage(spam, none).message;
    assert.ok(!m.includes("Rozhodnutí"));
    assert.ok(m.includes("pevná pravidla, tentokrát bez AI"));
  }
});

test("decision box through n8n's sanitiser: escaped, none of the message, only the page's own links", () => {
  const { page } = storedLead({ ...AI_OK, model: 'claude"><img src=x onerror=alert(1)>' });
  // receiptRow already stored such a model as "unknown"; a forged stored row is escaped anyway.
  const forged = visitorPage(storedLead(AI_OK).result, { ...storedLead(AI_OK).receipt, model: "<img src=x onerror=alert(1)>", workflow: "<script>" });
  for (const message of [page.message, forged.message]) {
    const html = handleNewlines(sanitizeHtml(message));
    assert.ok(!/<img|<script/i.test(html), html);
    assert.deepEqual([...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]), ['<a href="/overeni#u-2026-11-04-17">', '<a href="/soukromi">', '<a href="/form/poptavka">']);
  }
  assert.ok(page.message.includes("Claude (unknown)"));
  // The box holds none of the message, the IČO or the firm.
  const box = boxOf(page.message);
  for (const s of ["poptáváme", "sklenic", "27082440", "Novák", "Dlouhá", "hned"]) assert.ok(!box.includes(s), s);
});

test("result page with the Google Sheets copy on: the closing note names its rows, the box the public overview", () => {
  const { result, receipt, page } = storedLead(AI_OK);
  assert.ok(!page.message.includes("Google"), "copy off: the page says nothing about Google");
  const withIds = (ids) => visitorPage({ ...result, config: { publicDemo: true, ...ids } }, receipt).message;
  const both = withIds({ sheetsPrivateId: "P", sheetsPublicId: "Q" });
  assert.ok(both.includes("Řádky v Google Sheets se mažou také po 7 dnech, v historii verzí souborů ale zůstávají."), both);
  assert.ok(both.includes("The Google Sheets rows are deleted after 7 days too, but stay in the files&#39; version history.") || both.includes("but stay in the files' version history."), both);
  assert.ok(boxOf(both).includes("ve veřejném přehledu v Google Sheets"));
  for (const s of ["poptáváme", "sklenic", "27082440", "Novák", "Dlouhá", "hned"]) assert.ok(!boxOf(both).includes(s), s);
  // Only the private copy: the closing note, but no word of a public overview.
  const privateOnly = withIds({ sheetsPrivateId: "P", sheetsPublicId: "  " });
  assert.ok(privateOnly.includes("Řádky v Google Sheets"));
  assert.ok(!privateOnly.includes("veřejném přehledu"));
  // Still only the page's own links.
  const html = handleNewlines(sanitizeHtml(both));
  assert.deepEqual([...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]), ['<a href="/overeni#u-2026-11-04-17">', '<a href="/soukromi">', '<a href="/form/poptavka">']);
});
