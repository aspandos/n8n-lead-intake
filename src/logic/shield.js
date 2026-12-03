import { detectLanguage } from "./triage-rules.js";
import { checkTriage } from "./claude.js";
import { filterDownLabel } from "./emails.js";
import { createdAtToT } from "./receipts.js";

// The n8n side of the personal-data filter (DESIGN-SHIELD.md 4.1, 4.5 and 4.6, and the build spec's "n8n nodes").
// The filter itself is a local service (server/shield/server.py, Service API v1); these functions build its two
// requests and check its two answers, so the Code nodes "Připrav AI", "Výsledek skrytí", "Vyhodnoť AI" and
// "Výsledek vrácení" and the offline chain in pipeline.js run the same steps. They fail closed: an answer that is
// not exactly what the service gives sends nothing to Claude (a fixed failure code, never the service's text), and
// a failed restore leaves only stand-ins, never a detail, in the AI's text. No Node APIs: build.js pastes this
// module into the Code nodes. Every name here is unique across src/logic, because inline.js puts the modules in one
// scope.

export const SHIELD_API = 1;
// The filter writes its letters A to Z, AA to ZZ and AAA to ZZZ; a hide holding more than 78 details is refused by
// the service (422), so an answer with more is no answer of it.
export const SHIELD_MAX_HELD = 78;
// What a stand-in in the reply draft becomes: the draft never gets a detail back (the team copies it to the customer).
export const DRAFT_MARKER = { cs: "(vynecháno)", en: "(left out)" };
// The failure codes of Výsledek skrytí; http_NNN stands for any HTTP status 100 to 599.
export const SHIELD_FAILURES = ["request_failed", "http_NNN", "bad_answer", "version", "leak_check"];

// A held key exactly as the service writes it: "[label X]", the label 1 to 40 signs (spaces and diacritics allowed,
// no bracket or control sign), the letters one capital written 1 to 3 times. The same shape server.py checks.
const SHIELD_KEY = /^\[([^\[\]\x00-\x1f\x7f]{1,40}) ([A-Z])\2{0,2}\]$/u;
// A kind key of the hide's answer ("name", "birth_number").
const SHIELD_KIND = /^[a-z_]{1,40}$/;
const SHIELD_HASH = /^[0-9a-f]{64}$/;
// A stand-in as Claude may write it back, for the checks on every AI answer (review point 13): brackets around one
// to four words and the letters, one capital written 1 to 3 times, loose forms included ("[Telefon B]",
// "[ jméno A ]", "[date of birth C]", an invented "[jméno Z]"). The draft marker uses parentheses, and the draft
// clean-up's "[odkaz odstraněn]" ends in a small letter, so neither matches.
const SHIELD_SHAPE_SOURCE = String.raw`\[\s*\p{L}[\p{L}\p{M}.'’-]*(?:\s+\p{L}[\p{L}\p{M}.'’-]*){0,3}\s+([A-Z])\1{0,2}\s*\]`;

/** A fresh RegExp each time: a global one keeps its lastIndex between calls. */
const shieldShape = (flags = "u") => new RegExp(SHIELD_SHAPE_SOURCE, flags);

const shieldPlain = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** The body of an HTTP result as an object: n8n parses a JSON answer itself, a test or a stub may pass the text. */
function shieldBody(body) {
  let data = body;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return null; }
  }
  return shieldPlain(data) ? data : null;
}

/** The failure code of an HTTP result that did not answer 200, or "" when it did. */
function shieldHttpFailure(res) {
  const r = res && typeof res === "object" ? res : {};
  if (r.error || !r.statusCode) return "request_failed";
  const status = Number(r.statusCode);
  if (status === 200) return "";
  return Number.isInteger(status) && status >= 100 && status <= 599 ? `http_${status}` : "bad_answer";
}

const shieldEscape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** A text without the signs at its two ends that are neither a letter nor a digit (quotes, brackets, a full stop). */
const shieldCore = (text) => text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
// A word of a held value that holds a digit and is at least this long is checked on its own too (see shieldValueWords).
const SHIELD_PART_MIN = 6;

/** A text as a whole word: any case, its spaces as any run of spaces, with Unicode-aware edges; null under 3 signs. */
function shieldWholeWord(text) {
  const parts = text.split(/\s+/u).filter(Boolean);
  if ([...parts.join(" ")].length < 3) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])${parts.map(shieldEscape).join("\\s+")}(?![\\p{L}\\p{N}])`, "iu");
}

/**
 * What of a held value must not be left in a text, each as a whole word (NFC, any case, Unicode-aware edges: review
 * point 6, JavaScript's \b is ASCII-only, so a value starting or ending with "Š" would slip past it):
 * - the value without the quotes, brackets and punctuation the filter often holds with it ("„Tajne123“." is held,
 *   and a repeat written as Tajne123 is the same detail);
 * - each word of it that holds a digit and has 6 signs or more, for a value held with part of its cue ("is
 *   12/03/1985"): such a word is the detail itself, and ordinary text does not hold it by chance.
 * Values under three signs are not checked: they would match too much ordinary text.
 */
function shieldValueWords(value) {
  const core = shieldCore(String(value ?? "").normalize("NFC").trim());
  const words = [shieldWholeWord(core)];
  for (const part of core.split(/\s+/u).map(shieldCore)) {
    if (part !== core && /\p{N}/u.test(part) && [...part].length >= SHIELD_PART_MIN) words.push(shieldWholeWord(part));
  }
  return words.filter(Boolean);
}

/** Whether `text` holds any held value (see shieldValueWords), outside the held stand-ins themselves. */
function shieldHoldsValue(text, held) {
  let rest = String(text ?? "").normalize("NFC");
  for (const token of Object.keys(held)) rest = rest.split(token.normalize("NFC")).join(" ");
  return Object.values(held).some((value) => shieldValueWords(value).some((word) => word.test(rest)));
}

/** Whether a held map has the service's shape: at most 78 keys shaped "[label X]", each value a string. */
function shieldHeldOk(held) {
  if (!shieldPlain(held)) return false;
  const entries = Object.entries(held);
  if (entries.length > SHIELD_MAX_HELD) return false;
  return entries.every(([token, value]) => {
    const shape = SHIELD_KEY.exec(token);
    return shape !== null && shape[1] === shape[1].trim() && typeof value === "string";
  });
}

/**
 * The hide request for one message: the language from detectLanguage(), English or Czech (decision 3). normalize.js
 * cuts a message at 5000 UTF-16 units, which can split an emoji; the service refuses a lone surrogate (400 bad_text),
 * so each one becomes U+FFFD here and the lead is not lost to the rules over where the cut fell.
 */
export function hideRequest(message) {
  const text = String(message ?? "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "�");
  return { v: SHIELD_API, lang: detectLanguage(text) === "en" ? "en" : "cs", text };
}

/**
 * The answer of POST /v1/hide (the HTTP node's full response, or its error item) checked against what was sent:
 * { ok: true, text, held, kinds, count } or { ok: false, code } with a code of SHIELD_FAILURES. `filter` is the
 * build's config.versions.filter; an empty or missing one fails as "version". An empty held map passes: the
 * filter found nothing, and the text goes as typed.
 */
export function checkHidden(res, { lang, filter } = {}) {
  const failed = shieldHttpFailure(res);
  if (failed) return { ok: false, code: failed };
  const body = shieldBody(res.body);
  if (!body || body.v !== SHIELD_API || body.lang !== lang || typeof body.text !== "string" || !shieldHeldOk(body.held)) {
    return { ok: false, code: "bad_answer" };
  }
  if (!Array.isArray(body.kinds) || !body.kinds.every((k) => typeof k === "string" && SHIELD_KIND.test(k))) {
    return { ok: false, code: "bad_answer" };
  }
  if (typeof filter !== "string" || !SHIELD_HASH.test(filter) || body.filter !== filter) return { ok: false, code: "version" };
  if (shieldHoldsValue(body.text, body.held)) return { ok: false, code: "leak_check" };
  const held = {};
  for (const [token, value] of Object.entries(body.held)) held[token] = value;
  return { ok: true, text: body.text, held, kinds: [...new Set(body.kinds)].sort(), count: Object.keys(held).length };
}

/** The restore request for Claude's checked answer: the summary and the draft, with the held map of the hide. */
export function restoreRequest(shield, triage) {
  const held = {};
  for (const [token, value] of Object.entries(shield && shieldPlain(shield.held) ? shield.held : {})) held[token] = value;
  return {
    v: SHIELD_API,
    lang: shield && shield.lang === "en" ? "en" : "cs",
    held,
    values: { summary: String(triage?.summary ?? ""), reply_draft: String(triage?.reply_draft ?? "") },
  };
}

/**
 * A held stand-in written without its square brackets ("jméno A", "Telefon B", or in round ones, "(jméno A)"), as a
 * pattern: the label with its first letter in either case, the letters exactly (so "telefon a", with the Czech "a",
 * is no stand-in), Unicode-aware word edges. null for a key that is not a stand-in.
 */
function shieldBareForm(token) {
  const shape = SHIELD_KEY.exec(token);
  if (!shape) return null;
  const [label, letters] = [shape[1], token.slice(shape[1].length + 2, -1)];
  const first = [...label][0];
  const head = first.toLowerCase() === first.toUpperCase() ? shieldEscape(first) : `[${first.toLowerCase()}${first.toUpperCase()}]`;
  const words = `${head}${label.slice(first.length).split(/\s+/u).map(shieldEscape).join("\\s+")}\\s+${letters}`;
  return new RegExp(`\\(\\s*${words}\\s*\\)|(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, "gu");
}

/**
 * Every stand-in in a reply draft replaced by the marker: the held ones exactly, then any stand-in shape in brackets
 * (an invented or garbled one), then the held ones written without brackets (decision 6). { text, count } with the
 * number of markers put in. Used on every AI answer, after the service's own replacement, and alone when the restore
 * call failed, when only these steps stand between Claude's draft and the team.
 */
export function markDraft(text, held = {}, lang = "cs") {
  const marker = DRAFT_MARKER[lang === "en" ? "en" : "cs"];
  const tokens = Object.keys(shieldPlain(held) ? held : {});
  let count = 0;
  let out = String(text ?? "");
  for (const token of tokens) {
    const parts = out.split(token);
    count += parts.length - 1;
    out = parts.join(marker);
  }
  out = out.replace(shieldShape("gu"), () => (count++, marker));
  for (const token of tokens) {
    const bare = shieldBareForm(token);
    if (bare) out = out.replace(bare, () => (count++, marker));
  }
  return { text: out, count };
}

/** Whether a summary holds a stand-in shape other than the exact held stand-ins (the kept ones). */
export function hasLeftover(text, held = {}) {
  let rest = String(text ?? "");
  for (const token of Object.keys(shieldPlain(held) ? held : {})) rest = rest.split(token).join(" ");
  return shieldShape().test(rest);
}

/** The answer of POST /v1/restore, checked: { ok: true, values, leftover, draftRemoved } or { ok: false, code }. */
function shieldRestoreAnswer(res, { filter, held, triage }) {
  const failed = shieldHttpFailure(res);
  if (failed) return { ok: false, code: failed };
  const body = shieldBody(res.body);
  const values = body && body.values;
  const left = body && body.leftover;
  if (!body || body.v !== SHIELD_API || !shieldPlain(values) || typeof values.summary !== "string" || typeof values.reply_draft !== "string") {
    return { ok: false, code: "bad_answer" };
  }
  if (!shieldPlain(left) || typeof left.summary !== "boolean" || typeof left.reply_draft !== "boolean") return { ok: false, code: "bad_answer" };
  if (!Array.isArray(body.kept) || !body.kept.every((k) => typeof k === "string" && SHIELD_KIND.test(k))) return { ok: false, code: "bad_answer" };
  if (!Number.isInteger(body.draft_removed) || body.draft_removed < 0) return { ok: false, code: "bad_answer" };
  if (typeof filter !== "string" || !SHIELD_HASH.test(filter) || body.filter !== filter) return { ok: false, code: "version" };
  // The draft never gets a detail back: a held value in it that Claude did not write itself came from the restore.
  for (const [token, value] of Object.entries(held)) {
    const one = { [token]: value };
    if (shieldHoldsValue(values.reply_draft, one) && !shieldHoldsValue(triage.reply_draft, one)) return { ok: false, code: "leak_check" };
  }
  return { ok: true, values, leftover: left.summary || left.reply_draft, draftRemoved: body.draft_removed };
}

/**
 * The restored triage (Výsledek vrácení, DESIGN-SHIELD.md 4.5 as amended by decision 6): { ok, code, triage,
 * draftCleaned, leftover, draftRemoved, flags }. On success the summary has the allowlisted details back and the
 * draft only markers; checkTriage() runs again on the result (one line, 160 characters, the draft clean-up). A stand-in
 * shape the service left (or one it should have caught) still becomes a marker in the draft and sets the flags. On a
 * failed call Claude's category and priority stand, the summary keeps its stand-ins, every stand-in in the draft
 * becomes the marker, and the flag is filter_restore_failed: less data than without the filter, never more.
 */
export function checkRestored(res, { lang, held, triage, filter } = {}) {
  const map = shieldPlain(held) ? held : {};
  const answer = shieldRestoreAnswer(res, { filter, held: map, triage });
  const marked = answer.ok ? markDraft(answer.values.reply_draft, map, lang) : null;
  const restored = answer.ok ? checkTriage({ ...triage, summary: answer.values.summary, reply_draft: marked.text }) : null;
  if (!restored) {
    const draft = markDraft(triage.reply_draft, map, lang);
    const kept = checkTriage({ ...triage, reply_draft: draft.text });
    return {
      ok: false,
      code: answer.ok ? "bad_answer" : answer.code,
      triage: kept ? kept.triage : { ...triage, reply_draft: draft.text },
      draftCleaned: kept ? kept.draftCleaned : false,
      leftover: false,
      draftRemoved: draft.count,
      flags: ["filter_restore_failed", ...(draft.count > 0 ? ["draft_standin_removed"] : [])],
    };
  }
  const draftRemoved = answer.draftRemoved + marked.count;
  const leftover = answer.leftover || hasLeftover(answer.values.summary, map);
  return {
    ok: true,
    code: "",
    triage: restored.triage,
    draftCleaned: restored.draftCleaned,
    leftover,
    draftRemoved,
    flags: [...(leftover ? ["filter_leftover"] : []), ...(draftRemoved > 0 ? ["draft_standin_removed"] : [])],
  };
}

/**
 * What a run did with the filter, for the test webhook's answer and the eval (never a value or any text): whether it
 * was called, whether it worked, the failure ("<hide code>" or "restore_failed: <code>"), the kinds and number of
 * details hidden, whether a stand-in was left, and how many markers went into the draft. `hidden` is the `shield`
 * of Výsledek skrytí, `restored` the `restore` of Výsledek vrácení; either may be null.
 */
export function shieldSummary(hidden, restored = null) {
  if (!shieldPlain(hidden)) return { called: false, ok: false, reason: "", kinds: [], count: 0, leftover: false, draftRemoved: 0 };
  const hideCode = typeof hidden.code === "string" ? hidden.code : "";
  const restoreFailed = shieldPlain(restored) && restored.ok !== true;
  return {
    called: true,
    ok: hideCode === "" && !restoreFailed,
    reason: hideCode || (restoreFailed ? `restore_failed: ${restored.code}` : ""),
    kinds: Array.isArray(hidden.kinds) ? hidden.kinds.filter((k) => typeof k === "string" && SHIELD_KIND.test(k)) : [],
    count: Number.isInteger(hidden.count) ? hidden.count : 0,
    leftover: shieldPlain(restored) && restored.leftover === true,
    draftRemoved: shieldPlain(restored) && Number.isInteger(restored.draftRemoved) ? restored.draftRemoved : 0,
  };
}

const FILTER_DOWN_FLAG = /^ai_fallback: filter_down: ([a-z0-9_]+)$/;

/**
 * The alert row for odchozi_posta when the filter failed and the rules sorted a lead (its receipt's reason is
 * filter_down; DESIGN-SHIELD.md 4.6). The lead's team e-mail carries the same flag; this row is for whoever looks after
 * the service, in the table where the error workflow and the Sheets and Salesforce alerts leave theirs. It holds the
 * receipt's number and time and the failure code only, never a value of the lead. `receipt` is Zapiš účtenku's row,
 * `flags` Dokonči's.
 */
export function shieldAlert({ receipt, flags = [], teamEmail = "", nowMs = Date.now() } = {}) {
  const r = receipt !== null && typeof receipt === "object" ? receipt : {};
  const n = Number.isSafeInteger(r.id) && r.id >= 1 ? r.id : null;
  const t = createdAtToT(r.createdAt);
  const code = (Array.isArray(flags) ? flags : []).map((flag) => FILTER_DOWN_FLAG.exec(String(flag))?.[1]).find(Boolean) || "";
  const predmet = `Filtr osobních údajů neodpověděl${n ? `: účtenka č. ${n}` : ""}`;
  const text = [
    `Účtenka: ${n ? `č. ${n}` : "bez čísla"}${t ? `, ${t} (UTC)` : ""}`,
    `Důvod: ${code ? `${filterDownLabel(code)} (filter_down: ${code})` : "filter_down"}`,
    "",
    "Poptávka i její účtenka jsou uložené a zprávu roztřídila pravidla. K Claude se nic neodeslalo: bez odpovědi filtru workflow AI nevolá. Dokud filtr neodpovídá, půjde touto cestou každá poptávka, kterou by třídila AI. Zkontrolujte, že služba filtru běží (místně ji spouští npm run shield nebo npm start), a podívejte se do jejího výpisu.",
    "The personal-data filter failed: the lead and its receipt are stored and the rules sorted it; nothing went to Claude. Until the filter answers, every lead the AI would sort takes this path. Check that the filter service runs (npm run shield or npm start runs it locally).",
  ].join("\n");
  return { prijato: new Date(nowMs).toISOString(), druh: "chyba", komu: String(teamEmail ?? ""), predmet, text };
}
