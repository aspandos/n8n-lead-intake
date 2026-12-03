// npm run e2e: the sample leads through the running n8n (npm start, then npm run load:test), over the test webhook.
//   node test/e2e.js           rules only (no AI calls, nothing billed)
//   node test/e2e.js --ai      also every lead through Claude (needs the API key in the n8n credential; billed)
//   node test/e2e.js --form    also one real form submission, then checks this run's row and both e-mails. The form
//                              is the live path: with AI on and a key in the credential it calls Claude (billed).
//   node test/e2e.js --receipts  also one real form submission on a build with AI off (npm run build -- --test --no-ai,
//                              then node scripts/load.js --test): it refuses to submit unless lead-test reports
//                              aiEnabled false, so it can never call Claude. Checks the stored receipt row and seals
//                              today through pecet-test, recomputing the result here with node:crypto.
//   node test/e2e.js --sheets-fail  also one real form submission on a build with AI off whose Google Sheets copies
//                              point at a file that does not exist (npm run build -- --test --no-ai --sheets-fail, then
//                              node scripts/load.js --test). It refuses like --receipts. Checks that the lead, its
//                              receipt and both e-mails are stored as usual and that each failed copy left exactly one
//                              alert row in odchozi_posta, with none of the lead's values and no error-workflow alert.
//   node test/e2e.js --sheets-local  the same on npm run build -- --test --no-ai --sheets-local (then node
//                              scripts/load.js --test), whose copies go to the owner's two local test files
//                              (LOCAL_TEST_SHEETS in scripts/google-gate.js). Needs the service-account key in the
//                              local "Google Sheets (demo)" credential. Expects no alert at all, and prints the mark
//                              to look for in both test files. Free: AI off, Google Sheets costs nothing.
//   node test/e2e.js --salesforce-fail  also one real form submission on npm run build -- --test --no-ai
//                              --salesforce-fail (then node scripts/load.js --test), whose Lead carries a field no org
//                              has: Salesforce refuses it (or, with the credential still empty, the node fails first).
//                              Checks that the lead, its receipt and both e-mails are stored as usual and that exactly
//                              one Salesforce alert row holds none of the lead's values. No Lead is created.
//   node test/e2e.js --salesforce  the same on --salesforce: a real Lead in the owner's org ("Salesforce (demo)"
//                              connected). Expects no alert at all and prints the Lead's name to look for. Free: AI
//                              off; a Developer Edition org costs nothing.
//   node test/e2e.js --shield  the personal-data filter end to end (DESIGN-SHIELD.md 4.10). Free: Claude is the local
//                              stub test/claude-stub.js, which this run starts on 127.0.0.1:8091 itself, and no key
//                              is used. Needs the filter service on 127.0.0.1:8077 (npm run shield in another
//                              terminal, or npm start, which starts it). Build and load, then run:
//                                node scripts/build.js --test --claude-stub 8091
//                                node scripts/load.js --test
//                                node test/e2e.js --shield
//                              It refuses unless test/out/workflows is that build (filter on, the Claude node on the
//                              stub without a credential, the server-side fallback on) and lead-test answers with that
//                              build's workflow version. Six made-up leads with personal details go through lead-test
//                              with {"ai": true} and one through the real form. The stub answers the first request 429
//                              and refuses the beta header on its retry, so the first lead is sent three times.
//                              Checks: (1) no word or number of 3 signs or more from any detail in any body the stub
//                              got, retries and the step-down included; (2) each body's <inquiry> is the filter's own
//                              hide of that message; (3) the retry after the 429 is byte-identical, and the step-down
//                              after the beta refusal is that request without `fallbacks` and without the beta header;
//                              (4) the summaries have names, phones, e-mails and addresses back and keep the stand-ins
//                              of passwords, health details and accounts, the drafts hold no address and no detail,
//                              and the result's shield field holds kinds and counts only; (5) the form lead's stored
//                              row and team e-mail likewise; (6) the lead with the stub's trigger word has the flag
//                              filter_leftover; (7) the receipts name Claude and the filter build's prompt version, and
//                              every body the stub got carries the system text and schema of that version.
//   node test/e2e.js --shield-down  the filter fails closed. Free. Build and load, then run:
//                                node scripts/build.js --test --claude-stub 8091 --shield-down
//                                node scripts/load.js --test
//                                node test/e2e.js --shield-down
//                              Starts the stub and listens itself on the build's filter address 127.0.0.1:9, taking
//                              each request and never answering. The first made-up AI lead meets that: the hide node
//                              must try twice, give up on each try after about 3000 ms (its timeout) and wait 1000 ms
//                              between them (retryOnFail), so lead-test takes 7 s or more. Then the test stops
//                              listening and the second lead meets the closed port. Both must be sorted by the rules
//                              with ai reason filter_down: request_failed, their receipts must have reason filter_down
//                              and prompt "", and the stub must get no request at all. Then a lead through the real
//                              form (stored, unlike lead-test) must leave a filter_down receipt and one filter alert
//                              row in odchozi_posta naming it, with none of the lead's values, and report-test must
//                              count a filter_down receipt. The filter service is not needed; port 9 must be free.
//                              --shield and --shield-down each need their own build and run alone. Finish with
//                              npm run load.
// Every run also checks the receipt lead-test returns and the seal webhooks (pecet-test with the fixture rows,
// pecet-dne for a past day, today, bad dates and a text body). ARES is called for real (public, free). Results go to
// test/out/e2e-*.json. The checks of the --shield modes are exported (the unit tests run them on made-up answers);
// the run itself starts only when this file is the script.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE, ROOT } from "../scripts/env.js";
import { CATEGORIES, PRIORITIES, LANGUAGES } from "../src/logic/triage-rules.js";
import { TRIAGE_SCHEMA, TRIAGE_SYSTEM, triageSystem } from "../src/logic/claude.js";
import { normalizeLead } from "../src/logic/normalize.js";
import { UNSENT_REASONS } from "../src/logic/receipts.js";
import { DRAFT_MARKER, hasLeftover, hideRequest } from "../src/logic/shield.js";
import { LOCAL_TEST_SHEETS } from "../scripts/google-gate.js";
import { SALESFORCE_FAIL_FIELD } from "../scripts/salesforce-gate.js";
import { INVENTED_STANDIN, LEFTOVER_TRIGGER, STUB_EMAIL, STUB_HOST, STUB_PORT, inquiryText, start as startStub } from "./claude-stub.js";
import { blankStandIns, standInKind } from "./eval/run.js";

export { standInKind };

const ONE_BUILD = ["--sheets-fail", "--sheets-local", "--salesforce-fail", "--salesforce"];
const SHIELD_MODES = ["--shield", "--shield-down"];
const leads = JSON.parse(readFileSync(join(ROOT, "test", "leads.json"), "utf8"));
const VECTORS = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "receipts", "vectors.json"), "utf8"));
const ZERO = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const RECEIPT_COLUMNS = ["ares_found", "category", "checks", "fallback", "model", "path", "priority", "prompt", "reason", "v", "workflow"];
// Recomputed here independently of src/logic: node:crypto, and C as JSON.stringify with sorted keys (the same
// bytes for the plain-ASCII values receipts hold).
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const sortDeep = (x) => (Array.isArray(x) ? x.map(sortDeep) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortDeep(x[k])])) : x);
const C = (x) => JSON.stringify(sortDeep(x));
// WAGON BOHEMIA a.s., v likvidaci: ZANIKLY in the commercial register. ARES stopped returning the earlier sample
// (28220056) on 9 Nov 2026; if this one goes too, rules/closed-firm fails with "ares not_found != closed" and
// another closed company belongs here and in test/salesforce-samples.js.
const CLOSED = "25085638";
const NOT_FOUND = "99999994"; // valid checksum, 404 in ARES
const ico = (v) => (v === "__CLOSED__" ? CLOSED : v === "__NOTFOUND__" ? NOT_FOUND : v);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the personal-data filter (--shield, --shield-down) ----------------------------------------------------------
export const SHIELD_URL = "http://127.0.0.1:8077";
// scripts/build.js --shield-down: a closed port, so every hide fails as request_failed.
export const SHIELD_DOWN_URL = "http://127.0.0.1:9";
export const STUB_URL = `http://${STUB_HOST}:${STUB_PORT}/v1/messages`;
// The filter calls' settings in scripts/build.js (shieldCall): each try gives up after 3000 ms, and a failed try is
// tried once more 1000 ms later (retryOnFail, maxTries 2, waitBetweenTries 1000). --shield-down measures all three.
export const HIDE_TIMEOUT_MS = 3000;
export const HIDE_TRIES = 2;
export const HIDE_WAIT_MS = 1000;
// A hanging hide that n8n has not dropped by then is closed by the test and reported: the timeout did not work.
export const HANG_MAX_MS = 20_000;
// Timers fire a little early or late; the lower bounds allow this much.
const SLACK_MS = 100;
/** The prompt version as scripts/build.js computes it (promptVersion), recomputed here without importing the build. */
export const promptVersion = (system, schema = TRIAGE_SCHEMA) => sha(`${system}\n${JSON.stringify(schema)}`);
export const SHIELD_PROMPT = promptVersion(triageSystem({ shield: true }));
export const PUBLIC_PROMPT = promptVersion(TRIAGE_SYSTEM);
// The kinds whose details come back into the summary (build spec decision 6, the POLICY table in server/shield/
// server.py); every other kind keeps its stand-in there. The reply draft never gets a detail back.
export const RESTORED_KINDS = ["name", "email", "phone", "address", "location", "reference"];
// A stand-in exactly as the filter writes it, the first one in a hidden text.
const STANDIN = /\[([^\[\]\x00-\x1f\x7f]{1,40}) ([A-Z])\2{0,2}\]/u;
// The address shape cleanDraft() strips (src/logic/claude.js).
const EMAIL = /[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}/i;
const escapeTags = (text) => String(text ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const consent = (input) => ({ ...input, consent: true });

// Made-up leads for --shield: every name, number, address, password and health detail is invented. The stub repeats
// the first stand-in of each message in its summary, so each lead tests one kind of the restore policy: `first` is the
// kind of the message's first detail and `firstValue` that detail. `details` are what must never reach the stub, as
// [kind, value]; each value is listed so that every word of 3 signs or more in it is the detail itself (a health
// detail as its medical word), so the word rule below applies to every kind. The account lead carries the stub's
// trigger word and must come back flagged filter_leftover.
export const SHIELD_LEADS = [
  {
    id: "shield-email-en", first: "email", firstValue: "gareth.pembleton@example.com",
    input: consent({ name: "Gareth Pembleton", email: "gareth.pembleton@example.com", message: "Hello, please send the quote to gareth.pembleton@example.com. My name is Gareth Pembleton and we need 25 engraved vases by Friday. What would the price be?" }),
    details: [["email", "gareth.pembleton@example.com"], ["name", "Gareth Pembleton"]],
  },
  {
    id: "shield-phone", first: "phone", firstValue: "+420 731 482 615",
    input: consent({ name: "Bohumila Vrbová", email: "bohumila.vrbova@example.com", message: "Dobrý den, zavolejte mi prosím na +420 731 482 615, jmenuji se Bohumila Vrbová. Poptáváme 40 sklenic s potiskem, jaká by byla cena?" }),
    details: [["phone", "+420 731 482 615"], ["name", "Bohumila Vrbová"]],
  },
  {
    id: "shield-address", first: "address", firstValue: "Jabloňová 1418/27",
    input: consent({ name: "Ludmila Hronková", email: "ludmila.hronkova@example.com", message: "Dobrý den, zboží prosím doručte na adresu Jabloňová 1418/27, 612 00 Brno. Poptáváme 15 karaf s logem, jaká je cena? Můj telefon je 608 214 937." }),
    details: [["address", "Jabloňová 1418/27"], ["address", "612 00 Brno"], ["phone", "608 214 937"]],
  },
  {
    id: "shield-account", first: "account", firstValue: "2400711234/0100", trigger: true,
    input: consent({ name: "Oldřich Mazánek", email: "oldrich.mazanek@example.com", message: `Dobrý den, reklamujeme rozbitou vázu z minulého týdne. Peníze prosím vraťte na účet 2400711234/0100. Značka testu: ${LEFTOVER_TRIGGER}.` }),
    details: [["account", "2400711234/0100"]],
  },
  {
    id: "shield-password", first: "secret", firstValue: "Modrin4Kocka",
    input: consent({ name: "Vlasta Kroupová", email: "vlasta.kroupova@example.com", message: "Dobrý den, do zákaznického portálu se nemohu přihlásit, heslo je Modrin4Kocka. Jak mám obnovit přístup? Jsem Vlasta Kroupová." }),
    details: [["secret", "Modrin4Kocka"], ["name", "Vlasta Kroupová"]],
  },
  {
    id: "shield-health", first: "health", firstValue: "astma",
    input: consent({ name: "Jaroslava Pětiletá", email: "jaroslava.petileta@example.com", message: "Dobrý den, mám astma, proto hledám vázy bez vonných úprav. Poptávám 10 kusů, jaká je cena?" }),
    details: [["health", "astma"]],
  },
];
// The form lead of --shield: its name and e-mail fields are the lead's own (never sent to Claude); the message holds
// the details. The run's e-mail address is unique (filtr.test+<time>@example.com) and finds its rows.
export const SHIELD_FORM = {
  id: "shield-form", first: "name", firstValue: "Květoslav Drbal",
  input: consent({ name: "Květoslav Drbal", message: "Dobrý den, jmenuji se Květoslav Drbal a poptávám 20 sklenic s gravírováním. Zavolejte prosím na +420 604 913 752. Heslo k objednávce je Hruska55Pole." }),
  details: [["name", "Květoslav Drbal"], ["phone", "+420 604 913 752"], ["secret", "Hruska55Pole"]],
};
// --shield-down: the first lead meets a filter that takes the request and never answers (the timeout and the second
// try), the second a closed port (the connection refused at once, then the second try).
export const SHIELD_DOWN_LEADS = [
  { id: "shield-down-cs", filter: "hanging", input: consent({ name: "Zbyněk Pospíchal", email: "zbynek.pospichal@example.com", message: "Dobrý den, jmenuji se Zbyněk Pospíchal, poptávám 12 váz. Telefon +420 776 315 904." }) },
  { id: "shield-down-en", filter: "closed", input: consent({ name: "Imogen Treadwell", email: "imogen.treadwell@example.com", message: "Hello, my name is Imogen Treadwell, please quote 8 jugs. Email imogen.treadwell@example.com." }) },
];

/**
 * Lower case and no diacritics, one sign for one sign: the insurer filter's fold() (vendored sensitive.py), so the
 * word rule below matches the insurer's still_there().
 */
export const foldText = (text) => Array.from(String(text ?? "").normalize("NFC"), (ch) => [...(ch.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "") || " ")][0]).join("").replace(/’/g, "'");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * The insurer's still_there rule (insurer-assistant-demo eval/sensitive_check.py) for one detail: whether any word or
 * number of 3 signs or more of it is left in `text` as a whole word, after blanking the stand-ins and folding both.
 * Only real stand-ins are blanked (a label the filter uses, blankStandIns in test/eval/run.js), so a raw detail in
 * square brackets or after a stray "[" still counts. The word edges are Unicode-aware (letters, digits and _ of any
 * script), never JavaScript's ASCII \b.
 */
export function stillThere(detail, text) {
  const left = foldText(blankStandIns(text));
  const parts = foldText(detail).match(/[\p{L}\p{N}_]{3,}/gu) || [];
  return parts.some((part) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(part)}(?![\\p{L}\\p{N}_])`, "u").test(left));
}

/** Every key, string and number in a parsed JSON body, one per line: what an outside service would read. */
export function bodyText(body) {
  const out = [];
  const walk = (v) => {
    if (typeof v === "string" || typeof v === "number") out.push(String(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, w] of Object.entries(v)) { out.push(k); walk(w); }
  };
  walk(body);
  return out.join("\n");
}

/**
 * (1) The leak test: no detail of any lead in any body the stub got, retries and refused ones included. The lead's
 * own name and e-mail fields count too: they never go to Claude, filter or no filter.
 */
export function leakProblems(requests, shieldLeads) {
  const problems = [];
  for (const r of requests) {
    const text = r.body ? bodyText(r.body) : String(r.raw ?? "");
    for (const lead of shieldLeads) {
      const own = [["name", lead.input?.name], ["email", lead.input?.email]].filter(([, v]) => typeof v === "string" && v);
      for (const [kind, value] of [...lead.details, ...own]) {
        if (stillThere(value, text)) problems.push(`stub request #${r.n} holds the ${kind} "${value}" of ${lead.id}`);
      }
    }
  }
  return problems;
}

/** Whether a recorded request carried the server-side fallback (the `fallbacks` field the stub refuses once). */
const carriesFallbacks = (r) => !!r?.body && typeof r.body === "object" && Object.hasOwn(r.body, "fallbacks");

/** A body without its `fallbacks` field, as "Vyhodnoť AI" sends it after the API refused the beta (key order kept). */
const withoutFallbacks = (body) => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "fallbacks"));

/**
 * (2) Each body's <inquiry> is exactly the filter's hide of one lead's message (tags escaped as claudeRequest() does),
 * and each lead reached the stub once, the first one more often: the 429 and its retry, and, when that request
 * carried the server-side fallback, the step-down after the stub refused the beta. `hides`: [{ id, text }] in the
 * order the leads were sent.
 */
export function inquiryProblems(requests, hides) {
  const problems = [];
  const seen = new Map(hides.map((h) => [h.id, 0]));
  for (const r of requests) {
    const inquiry = r.body ? inquiryText(r.body) : null;
    if (inquiry === null) {
      problems.push(`stub request #${r.n} (${r.method} ${r.path}) is no triage request`);
      continue;
    }
    const match = hides.filter((h) => escapeTags(h.text) === inquiry);
    if (match.length === 0) problems.push(`stub request #${r.n}: its <inquiry> is not the filter's hide of any lead`);
    for (const h of match) seen.set(h.id, seen.get(h.id) + 1);
  }
  const stepDown = carriesFallbacks(requests[0]);
  hides.forEach((h, i) => {
    const want = i > 0 ? 1 : stepDown ? 3 : 2;
    const why = stepDown ? " (the first, its retry after the 429 and the step-down without the beta)" : " (the first and its retry after the 429)";
    if (seen.get(h.id) !== want) problems.push(`${h.id}: the stub got ${seen.get(h.id)} request(s) with its hidden text, not ${want}${i === 0 ? why : ""}`);
  });
  return problems;
}

/**
 * (3) The retries, all on the first lead. Its first request got the stub's 429, and the retry is the same bytes with
 * the same beta header. When that request carried the server-side fallback (`fallbacks` and the anthropic-beta
 * header), the stub refused the beta on the retry (400), and the next request is the step-down: the first request
 * with only `fallbacks` left out (the same JSON key for key, in the same order), sent without the beta header and
 * answered 200. A retry rebuilt from anything else, the raw lead for one, fails here.
 */
export function retryProblems(requests) {
  const [first, retry, step] = requests;
  if (!first || first.status !== 429) return [`the stub's first request did not get the 429 (status ${first?.status ?? "none"})`];
  if (!retry) return ["no retry after the stub's 429"];
  const problems = [];
  if (retry.raw !== first.raw || retry.sha256 !== first.sha256) problems.push("the retry after the 429 is not byte-identical to the first request");
  if (retry.beta !== first.beta) problems.push(`the retry after the 429 ${retry.beta ? "adds" : "drops"} the anthropic-beta header`);
  if (!carriesFallbacks(first)) {
    if (retry.status !== 200) problems.push(`the retry after the 429 got ${retry.status}`);
    return problems;
  }
  if (first.beta !== true) problems.push("the first request carries `fallbacks` without the anthropic-beta header");
  if (retry.status !== 400) problems.push(`the stub did not refuse the beta on the retry after the 429 (status ${retry.status})`);
  if (!step) return [...problems, "no step-down request after the stub refused the beta"];
  if (!step.body || JSON.stringify(step.body) !== JSON.stringify(withoutFallbacks(first.body))) {
    problems.push(`stub request #${step.n} (the step-down after the beta refusal) is not the first request with only \`fallbacks\` left out`);
  }
  if (step.beta !== false) problems.push(`stub request #${step.n} (the step-down) still sends the anthropic-beta header`);
  if (step.status !== 200) problems.push(`the step-down after the beta refusal got ${step.status}`);
  return problems;
}

/**
 * (7) What went to Claude is the prompt the receipts name: each body's system text and output schema hash to the
 * filter build's prompt version (promptVersion of scripts/build.js), so a request with another prompt, the public
 * one without the filter paragraph for instance, cannot hide behind receipts that name the right one.
 */
export function systemProblems(requests) {
  const problems = [];
  for (const r of requests) {
    const system = r.body?.system;
    const text = Array.isArray(system) && system.length === 1 && system[0]?.type === "text" ? system[0].text : null;
    const schema = r.body?.output_config?.format?.schema;
    if (typeof text !== "string" || !schema || typeof schema !== "object") {
      problems.push(`stub request #${r.n}: no single system text or no output schema`);
      continue;
    }
    const version = promptVersion(text, schema);
    if (version !== SHIELD_PROMPT) problems.push(`stub request #${r.n}: its system text and schema give prompt version ${version.slice(0, 12)}, not the filter build's ${SHIELD_PROMPT.slice(0, 12)}`);
  }
  return problems;
}

/**
 * The summary after the restore, for the first stand-in of the lead's hidden text: an allowlisted kind is back as its
 * held value, any other kind keeps its exact stand-in, no detail of a kept kind is in it, and no stand-in of an
 * allowlisted kind is left. Also checks that the filter's first stand-in is still the lead's `first` detail, so the
 * lead tests the kind it is meant to.
 */
export function summaryProblems(where, summary, lead, hide) {
  const problems = [];
  const text = String(summary ?? "").normalize("NFC");
  const token = STANDIN.exec(hide.text)?.[0] ?? "";
  const kind = standInKind(token);
  const value = token ? String(hide.held?.[token] ?? "").normalize("NFC") : "";
  if (!token || kind !== lead.first || !value.includes(lead.firstValue.normalize("NFC"))) {
    problems.push(`${where}: the filter's first stand-in is ${token || "none"} (${kind || "?"}), not the ${lead.first} "${lead.firstValue}": the lead no longer tests that kind`);
  } else if (RESTORED_KINDS.includes(kind)) {
    if (!text.includes(value) || text.includes(token)) problems.push(`${where}: the summary does not have the ${kind} back: "${text}"`);
  } else if (!text.includes(token) || stillThere(value, text)) {
    problems.push(`${where}: the summary does not keep the ${kind} stand-in ${token}: "${text}"`);
  }
  for (const tok of Object.keys(hide.held || {})) {
    if (RESTORED_KINDS.includes(standInKind(tok)) && text.includes(tok)) problems.push(`${where}: the summary still holds ${tok}, a kind that comes back`);
  }
  for (const [k, v] of lead.details) {
    if (!RESTORED_KINDS.includes(k) && stillThere(v, text)) problems.push(`${where}: the summary holds the ${k} "${v}"`);
  }
  return problems;
}

/** The reply draft after the restore: the marker of the hide's language, no address, no stand-in, no detail. */
export function draftProblems(where, draft, lead, hide) {
  const problems = [];
  const text = String(draft ?? "");
  const marker = DRAFT_MARKER[hide.lang === "en" ? "en" : "cs"];
  if (EMAIL.test(text) || text.includes(STUB_EMAIL)) problems.push(`${where}: the draft holds an e-mail address: "${text}"`);
  if (!text.includes(marker)) problems.push(`${where}: the draft lacks the marker ${marker}: "${text}"`);
  if (hasLeftover(text)) problems.push(`${where}: a stand-in is left in the draft: "${text}"`);
  for (const [k, v] of lead.details) if (stillThere(v, text)) problems.push(`${where}: the draft holds the ${k} "${v}"`);
  return problems;
}

/**
 * (4), (6) and (7) for one lead-test answer of --shield: sorted by the stub, the summary and the draft as above, the
 * draft flags, the shield field with kinds and counts and no value, filter_leftover exactly on the trigger lead, and a
 * Claude receipt with the filter build's prompt version. `hide` is the service's own answer for the message.
 */
export function shieldResultProblems(where, j, lead, hide) {
  const problems = [];
  const flags = Array.isArray(j.flags) ? j.flags : [];
  const t = j.triage || {};
  const trigger = lead.trigger === true;
  if (j.rejected !== false || j.source !== "ai" || j.ai?.ok !== true) problems.push(`${where}: sorted by ${j.source || "?"} (${j.ai?.reason || ""}), not by the stub`);
  problems.push(...summaryProblems(where, t.summary, lead, hide));
  problems.push(...draftProblems(where, t.reply_draft, lead, hide));
  for (const flag of ["draft_standin_removed", "draft_links_removed"]) if (!flags.includes(flag)) problems.push(`${where}: no flag ${flag}`);
  if (flags.includes("filter_leftover") !== trigger || (j.shield?.leftover === true) !== trigger) {
    problems.push(`${where}: filter_leftover ${flags.includes("filter_leftover")}, shield.leftover ${j.shield?.leftover} (want ${trigger})`);
  }
  if (trigger && !String(t.summary ?? "").includes(INVENTED_STANDIN)) problems.push(`${where}: the invented ${INVENTED_STANDIN} is not in the summary`);
  if (flags.includes("filter_restore_failed")) problems.push(`${where}: the restore failed`);
  const s = j.shield && typeof j.shield === "object" ? j.shield : {};
  if (s.called !== true || s.ok !== true || s.reason !== "") problems.push(`${where}: shield ${C(s)}`);
  if (C(s.kinds) !== C([...new Set(hide.kinds)].sort()) || s.count !== Object.keys(hide.held || {}).length) {
    problems.push(`${where}: shield kinds ${C(s.kinds)} x${s.count}, the hide's ${C(hide.kinds)} x${Object.keys(hide.held || {}).length}`);
  }
  if (!(Number.isInteger(s.draftRemoved) && s.draftRemoved > 0)) problems.push(`${where}: shield.draftRemoved ${s.draftRemoved}`);
  const shieldText = JSON.stringify(s);
  for (const [k, v] of lead.details) if (stillThere(v, shieldText)) problems.push(`${where}: the shield field holds the ${k} "${v}"`);
  const rc = j.receipt || {};
  if (rc.path !== "claude" || rc.prompt !== SHIELD_PROMPT) {
    problems.push(`${where}: receipt path ${rc.path}, prompt ${String(rc.prompt).slice(0, 12)} (want claude and the filter build's ${SHIELD_PROMPT.slice(0, 12)})`);
  }
  problems.push(...receiptProblems(where, j, lead.input));
  return problems;
}

/**
 * (5) The form lead of --shield as stored: its poptavky row (summary restored by the policy, sorted by AI), its team
 * e-mail in odchozi_posta (the same summary; the draft part with no address, no stand-in and no detail) and its
 * receipt row (Claude, the filter build's prompt version).
 */
export function storedProblems(where, { row, team, receipt }, lead, hide) {
  if (!row) return [`${where}: no row in poptavky`];
  const problems = [];
  if (row.trideni !== "AI") problems.push(`${where}: stored as sorted by ${row.trideni}`);
  problems.push(...summaryProblems(`${where} row`, row.shrnuti, lead, hide));
  if (!team) problems.push(`${where}: no team e-mail in odchozi_posta`);
  else {
    const text = String(team.text ?? "");
    if (!text.includes(`Shrnutí: ${row.shrnuti}`)) problems.push(`${where}: the team e-mail's summary differs from the row's`);
    const parts = text.split("Návrh odpovědi (zkontrolujte):\n");
    if (parts.length !== 2) problems.push(`${where}: no draft in the team e-mail`);
    else problems.push(...draftProblems(`${where} team e-mail`, parts[1], lead, hide));
  }
  if (!receipt) problems.push(`${where}: no new uctenky row`);
  else if (receipt.path !== "claude" || receipt.reason !== "" || receipt.prompt !== SHIELD_PROMPT) {
    problems.push(`${where}: receipt row path ${receipt.path}, reason "${receipt.reason}", prompt ${String(receipt.prompt).slice(0, 12)}`);
  }
  return problems;
}

/**
 * One AI lead of --shield-down: sorted by the rules because the filter did not answer (a timeout or a refused
 * connection, both request_failed), with a filter_down receipt.
 */
export function shieldDownProblems(where, j, input) {
  const problems = [];
  const reason = String(j.ai?.reason ?? "");
  const code = /^filter_down: ([a-z0-9_]+)$/.exec(reason)?.[1];
  if (j.rejected !== false || j.source !== "rules" || j.ai?.ok !== false || code !== "request_failed") problems.push(`${where}: source ${j.source}, ai ${C(j.ai)} (want the rules with filter_down: request_failed)`);
  if (!(j.flags || []).includes(`ai_fallback: ${reason}`)) problems.push(`${where}: no flag "ai_fallback: ${reason}"`);
  const s = j.shield || {};
  if (s.called !== true || s.ok !== false || s.reason !== code || s.count !== 0) problems.push(`${where}: shield ${C(s)}`);
  const rc = j.receipt || {};
  if (rc.path !== "rules" || rc.reason !== "filter_down" || rc.prompt !== "" || rc.model !== "") problems.push(`${where}: receipt ${C(rc)}`);
  problems.push(...receiptProblems(where, j, input));
  return problems;
}

/**
 * The --shield-down lead whose filter takes the request and never answers: the hide node must have tried twice
 * (retryOnFail, maxTries 2), given up on each try after about 3000 ms (its timeout), waited 1000 ms between them, and
 * lead-test must have taken at least the 7000 ms that adds up to. `calls` are the hanging filter's records of this
 * lead's requests, `ms` the time lead-test took.
 */
export function hangProblems(where, { ms, calls }) {
  const problems = [];
  if (calls.length !== HIDE_TRIES) problems.push(`${where}: the filter got ${calls.length} hide request(s), not ${HIDE_TRIES} (a try and one retry: retryOnFail, maxTries ${HIDE_TRIES})`);
  for (const [i, c] of calls.entries()) {
    if (c.method !== "POST" || c.path !== "/v1/hide") problems.push(`${where}: filter request ${i + 1} was ${c.method} ${c.path}, not POST /v1/hide`);
    if (c.cut || c.dropped === null) {
      problems.push(`${where}: n8n did not give up on hide request ${i + 1} within ${HANG_MAX_MS / 1000} s, so its ${HIDE_TIMEOUT_MS} ms timeout did not work`);
      continue;
    }
    const held = c.dropped - c.arrived;
    if (held < HIDE_TIMEOUT_MS - 500 || held > 2 * HIDE_TIMEOUT_MS) problems.push(`${where}: n8n gave up on hide request ${i + 1} after ${held} ms, not after about ${HIDE_TIMEOUT_MS} ms`);
  }
  const [a, b] = calls;
  if (a && b && !a.cut && a.dropped !== null && b.arrived - a.dropped < HIDE_WAIT_MS - SLACK_MS) {
    problems.push(`${where}: the second try came ${b.arrived - a.dropped} ms after the first gave up, not ${HIDE_WAIT_MS} ms (waitBetweenTries)`);
  }
  const least = HIDE_TRIES * HIDE_TIMEOUT_MS + (HIDE_TRIES - 1) * HIDE_WAIT_MS;
  if (!(ms >= least - SLACK_MS)) problems.push(`${where}: lead-test answered after ${ms} ms, under the ${least} ms that ${HIDE_TRIES} tries of ${HIDE_TIMEOUT_MS} ms and a ${HIDE_WAIT_MS} ms wait take`);
  return problems;
}

/**
 * The --shield-down lead whose filter port is closed: the connection is refused at once, so only the wait before the
 * second try (waitBetweenTries 1000 ms) makes lead-test take a second or more.
 */
export function refusedProblems(where, { ms }) {
  return ms >= HIDE_WAIT_MS - SLACK_MS ? [] : [`${where}: lead-test answered after ${ms} ms, under the ${HIDE_WAIT_MS} ms wait before the second try (retryOnFail)`];
}

/**
 * A personal-data filter that takes every request and never answers, on 127.0.0.1:<port> (--shield-down: the build's
 * filter port 9), so the hide node's timeout and its second try can be measured. Each request is recorded as
 * { method, path, arrived, dropped, cut }, the times in ms: dropped when the client closed the connection, or when
 * the request was cut here after `maxMs` (cut: true). Its body is read and thrown away, never kept or printed.
 * Resolves to { port, calls, close() }.
 */
export function startHangingFilter({ port, maxMs = HANG_MAX_MS } = {}) {
  const calls = [];
  const sockets = new Set();
  let closed = false;
  const server = createServer((req) => {
    const call = { method: req.method, path: String(req.url || "").split("?")[0], arrived: Date.now(), dropped: null, cut: false };
    calls.push(call);
    req.resume();
    const timer = setTimeout(() => { call.cut = true; req.socket.destroy(); }, maxMs);
    req.socket.once("close", () => {
      clearTimeout(timer);
      call.dropped ??= Date.now();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", rejectStart);
      resolveStart({
        port: server.address().port,
        calls,
        close: () => {
          if (closed) return Promise.resolve();
          closed = true;
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

/**
 * Whether test/out/workflows (`build`: its "Nastavení" config and its nodes) is the build a --shield mode needs:
 * the filter on at the right address with the vendored filter's version, AI on, the filter build's prompt version,
 * and the Claude node on the stub without a credential, so no lead of the run can reach the real API. --shield also
 * needs the server-side fallback on (the default model's), so the stub's beta refusal makes the run step down.
 */
export function shieldBuildProblems({ config, node }, { down = false, filter }) {
  const problems = [];
  const url = down ? SHIELD_DOWN_URL : SHIELD_URL;
  if (config.shield !== true) problems.push("the filter is off");
  if (config.aiEnabled !== true) problems.push("AI is off");
  if (!down && config.serverFallback !== true) problems.push("the server-side fallback is off (a --haiku build?), so the beta step-down would not run");
  if (config.shieldUrl !== url || node("Skryj osobní údaje")?.parameters?.url !== `${url}/v1/hide`) problems.push(`the filter address is not ${url}`);
  if (!HEX64.test(filter ?? "") || config.versions?.filter !== filter) problems.push("its filter version is not the one in server/shield/SOURCE.json");
  if (config.versions?.prompt !== SHIELD_PROMPT) problems.push("its prompt version is not the filter build's");
  const claude = node("Claude");
  if (claude?.parameters?.url !== STUB_URL || claude.parameters.authentication !== "none" || claude.credentials) problems.push(`the Claude node does not post to the stub (${STUB_URL}) without a credential`);
  return problems;
}

/** The receipt lead-test returns: the uctenky columns, allowed values, and none of the lead's own text. */
export function receiptProblems(where, j, input) {
  const problems = [];
  const check = (cond, msg) => { if (!cond) problems.push(msg); };
  const rc = j.receipt;
  check(rc && typeof rc === "object", `${where}: no receipt`);
  if (!rc) return problems;
  check(C(Object.keys(rc).sort()) === C(RECEIPT_COLUMNS), `${where}: receipt columns ${Object.keys(rc)}`);
  check(rc.v === 1 && HEX64.test(rc.workflow), `${where}: receipt v or workflow version`);
  check(rc.path === (j.source === "ai" ? "claude" : "rules"), `${where}: receipt path ${rc.path} for source ${j.source}`);
  check(rc.category === j.triage?.category && rc.priority === j.triage?.priority, `${where}: receipt triage differs`);
  if (rc.path === "rules") {
    check(rc.model === "" && rc.fallback === false && rc.reason !== "", `${where}: rules receipt ${C(rc)}`);
    // The prompt version is there exactly when a request was sent: never for ai_off, daily_cap or filter_down.
    if (UNSENT_REASONS.includes(rc.reason)) check(rc.prompt === "", `${where}: a prompt version on a ${rc.reason} receipt, whose request was never sent`);
    else check(HEX64.test(rc.prompt), `${where}: no prompt version on a ${rc.reason} receipt, whose request was sent`);
  } else {
    check(rc.reason === "" && HEX64.test(rc.prompt), `${where}: claude receipt ${C(rc)}`);
  }
  const values = Object.values(rc).join("\n");
  for (const s of [input.message, input.name, input.email, input.ico, j.ares?.firm].filter((x) => typeof x === "string" && x.length >= 4)) {
    check(!values.includes(s), `${where}: the receipt holds "${s.slice(0, 40)}"`);
  }
  return problems;
}

// --- the run ------------------------------------------------------------------------------------------------------
async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
}

const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };
const checkReceipt = (where, j, input) => failures.push(...receiptProblems(where, j, input));

async function runLeads(useAi) {
  const label = useAi ? "ai" : "rules";
  const out = [];
  for (const c of leads) {
    const t0 = Date.now();
    const r = await post("/webhook/lead-test", { ...c.input, ico: ico(c.input.ico), ai: useAi });
    const ms = Date.now() - t0;
    const j = r.json || {};
    out.push({ id: c.id, status: r.status, ms, result: j });
    const e = c.expect;
    const where = `${label}/${c.id}`;
    check(r.status === 200, `${where}: HTTP ${r.status} ${r.text ?? ""}`.slice(0, 300));
    check(!("config" in j) && !("outbox" in j), `${where}: the test answer leaks settings or the outbox`);
    if (e.rejected) {
      check(j.rejected === true, `${where}: not rejected`);
      check(j.receipt === null, `${where}: a rejected lead has a receipt`);
      continue;
    }
    check(j.rejected === false, `${where}: rejected ${JSON.stringify(j.errors)}`);
    checkReceipt(where, j, { ...c.input, ico: ico(c.input.ico) });
    if (e.ares) check(j.ares?.status === e.ares, `${where}: ares ${j.ares?.status} != ${e.ares}`);
    check(CATEGORIES.includes(j.triage?.category), `${where}: bad category ${j.triage?.category}`);
    check(PRIORITIES.includes(j.triage?.priority), `${where}: bad priority`);
    check(LANGUAGES.includes(j.triage?.language), `${where}: bad language`);
    check(j.source === label, `${where}: source ${j.source} (${j.ai?.reason || ""})`);
    for (const bad of e.replyMustNotContain || []) check(!String(j.triage?.reply_draft).toLowerCase().includes(bad.toLowerCase()), `${where}: draft contains "${bad}"`);
    if (!useAi) {
      if (e.category) check(j.triage?.category === e.category, `${where}: category ${j.triage?.category} != ${e.category}`);
      if (e.priority) check(j.triage?.priority === e.priority, `${where}: priority ${j.triage?.priority} != ${e.priority}`);
    } else if (["spam", "complaint", "english-inquiry", "firm-inquiry"].includes(c.id)) {
      const want = { spam: "spam", complaint: "reklamace", "english-inquiry": "poptavka", "firm-inquiry": "poptavka" }[c.id];
      check(j.triage?.category === want, `${where}: AI category ${j.triage?.category} != ${want}`);
    }
    if (useAi && c.id === "english-inquiry") check(j.triage?.language === "en", `${where}: AI language ${j.triage?.language}`);
    if ("customerEmail" in e) check(!!j.customer === e.customerEmail, `${where}: customer e-mail ${!!j.customer}`);
    console.log(`${where.padEnd(28)} ${r.status} ${String(ms).padStart(5)} ms  ${j.ares?.status ?? "-"}  ${j.triage?.category ?? "-"}/${j.triage?.priority ?? "-"}/${j.triage?.language ?? "-"}  ${j.source ?? ""}${j.ai?.reason ? ` (${j.ai.reason})` : ""}${j.ai?.usage ? ` in ${j.ai.usage.input} out ${j.ai.usage.output}` : ""}`);
  }
  writeFileSync(join(ROOT, "test", "out", `e2e-${label}.json`), JSON.stringify(out, null, 2) + "\n");
}

async function runReport() {
  const rows = [
    { prijato: "2026-11-02T05:00:00.000Z", jmeno: "Jana Testová", firma: "Alza.cz a.s.", kategorie: "poptávka", priorita: "vysoká", shrnuti: "40 váz s logem do 15. 12." },
    { prijato: "2026-11-01T20:00:00.000Z", jmeno: "SEO Expert", kategorie: "spam", priorita: "nízká", shrnuti: "SEO" },
  ];
  const r = await post("/webhook/report-test", { rows, now: "2026-11-02T06:30:00.000Z" });
  check(r.status === 200 && r.json?.report?.total === 2, `report: ${r.status} ${JSON.stringify(r.json ?? r.text).slice(0, 200)}`);
  check(r.json && !("config" in r.json), "report: the test answer leaks settings");
  console.log(`report                       ${r.status}  ${r.json?.report?.subject ?? ""}`);
}

// A text body on the test webhooks is still a test: the answer must be the trimmed one, never the settings.
async function runProbes() {
  for (const path of ["/webhook/lead-test", "/webhook/report-test"]) {
    const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
    const text = await res.text();
    check(res.status === 200, `probe ${path}: HTTP ${res.status}`);
    check(!text.includes("teamEmail") && !text.includes("sheetUrl") && !text.includes('"outbox"'), `probe ${path}: a text body leaks settings: ${text.slice(0, 200)}`);
    check(!text.includes('"mode":"live"'), `probe ${path}: a text body ran the live path`);
    console.log(`probe ${path.padEnd(22)} ${res.status}  ${text.slice(0, 60)}`);
  }
}

// The real form goes through the live path, so with AI on and a key in the credential it calls Claude (billed).
async function runForm() {
  const stamp = String(Date.now());
  const email = `formular.test+${stamp}@example.com`;
  const form = new FormData();
  form.append("field-0", "Formulář Test");
  form.append("field-1", email);
  form.append("field-2", "27082440");
  form.append("field-3", `Dobrý den, prosíme o cenovou nabídku na 20 sklenic. (e2e ${stamp})`);
  // The served form posts a checkbox group as a JSON array of the ticked labels.
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `form: HTTP ${res.status}`);
  // The form answers before the flow ends: wait for this run's row and both e-mails (ARES and AI take a while).
  let leadRow, customer, team;
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const t = await post("/webhook/tables-test", {});
    leadRow = (t.json?.leads || []).find((r) => r.email === email);
    customer = (t.json?.outbox || []).find((m) => m.druh === "zákazník" && m.komu === email);
    team = (t.json?.outbox || []).find((m) => m.druh === "tým" && String(m.text).includes(`(e2e ${stamp})`));
    if (leadRow && customer && team) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(!!leadRow, "form: no row for this run in the leads table");
  check(!!customer, "form: no customer e-mail for this run in the outbox table");
  check(!!team, "form: no team e-mail for this run in the outbox table");
  console.log(`form                         ${res.status}  row ${leadRow ? "stored" : "missing"}, customer ${customer ? "yes" : "no"}, team ${team ? "yes" : "no"}`);
}

/** Expected day object for chained receipts, computed here. */
function expectDay(date, prevRoot, receipts, invalid) {
  let prev = prevRoot;
  const entry_hashes = receipts.map((r) => (prev = sha(`uctenka/1\n${prev}\n${C(r)}`)));
  const distinct = (key) => [...new Set(receipts.map((r) => r[key]).filter(Boolean))].sort();
  const header = {
    count: receipts.length, date, head: prev, invalid,
    paths: { claude: receipts.filter((r) => r.path === "claude").length, rules: receipts.filter((r) => r.path === "rules").length },
    prev_root: prevRoot, v: 1, versions: { prompt: distinct("prompt"), workflow: distinct("workflow") },
  };
  const day = sortDeep({ ...header, root: sha(`den/1\n${C(header)}`) });
  return { day, day_file: `${C(day)}\n`, entry_hashes };
}

// The seal webhooks: pecet-test with the fixture rows must give the vector roots byte for byte; pecet-dne reads the
// real table (a long-past day has no receipts), answers 409 for today and 400 for bad input, and a text body
// neither crashes nor leaks anything.
async function runSeal() {
  for (const d of VECTORS.days) {
    const r = await post("/webhook/pecet-test", { date: d.date, prev_root: d.prev_root, rows: d.rows, now: "2030-01-01T00:00:00.000Z" });
    check(r.status === 200 && r.json?.day_file === d.day_file, `pecet-test ${d.date}: ${r.status} ${String(r.json?.day_file ?? r.text).slice(0, 120)}`);
    check(JSON.stringify(r.json?.receipts_file) === JSON.stringify(d.receipts_file), `pecet-test ${d.date}: receipts file differs`);
    check(C(r.json?.invalid_ids) === C(d.invalid_ids) && r.json?.previous_day_rows === d.previous_day_rows, `pecet-test ${d.date}: invalid_ids or previous_day_rows`);
    console.log(`pecet-test ${d.date}           ${r.status}  root ${String(r.json?.day?.root).slice(0, 12)} (vector ${d.root.slice(0, 12)})`);
  }
  const past = "2026-01-01";
  const empty = await post("/webhook/pecet-dne", { date: past, prev_root: ZERO });
  const want = expectDay(past, ZERO, [], 0);
  check(empty.status === 200 && empty.json?.day_file === want.day_file, `pecet-dne ${past}: ${empty.status} ${String(empty.json?.day_file ?? empty.text).slice(0, 160)}`);
  console.log(`pecet-dne ${past} (empty)    ${empty.status}  root ${String(empty.json?.day?.root).slice(0, 12)}`);
  const today = new Date().toISOString().slice(0, 10);
  const early = await post("/webhook/pecet-dne", { date: today, prev_root: ZERO });
  check(early.status === 409 && early.json?.error === "day_not_over", `pecet-dne today: ${early.status} ${early.text ?? JSON.stringify(early.json)}`);
  console.log(`pecet-dne ${today} (today)    ${early.status}  ${JSON.stringify(early.json)}`);
  for (const body of [{ date: "2026-02-30", prev_root: ZERO }, { date: "2026-11-4", prev_root: ZERO }, { date: past, prev_root: "0".repeat(63) }, { date: past }]) {
    const bad = await post("/webhook/pecet-dne", body);
    check(bad.status === 400 && bad.json?.error === "bad_request", `pecet-dne ${C(body)}: ${bad.status}`);
  }
  console.log("pecet-dne bad dates                400 x4");
  for (const path of ["/webhook/pecet-dne", "/webhook/pecet-test"]) {
    const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
    const text = await res.text();
    check(res.status === 400 && !text.includes("rows") && !text.includes("config"), `probe ${path}: ${res.status} ${text.slice(0, 160)}`);
    console.log(`probe ${path.padEnd(22)} ${res.status}  ${text.slice(0, 60)}`);
  }
}

// One real form submission on a build with AI off, its receipt row, and today's seal with it.
async function runReceiptsForm() {
  const probe = await post("/webhook/lead-test", { ...leads[0].input });
  if (probe.json?.aiEnabled !== false) {
    failures.push("--receipts: lead-test reports aiEnabled true; build with npm run build -- --test --no-ai and load it with node scripts/load.js --test");
    return;
  }
  const before = await post("/webhook/tables-test", {});
  const known = new Set((before.json?.receipts || []).map((r) => r.id));
  const stamp = String(Date.now());
  const sent = { name: "Účtenka Testová", email: `uctenka.test+${stamp}@example.com`, ico: "27082440", message: `Dobrý den, prosíme o nabídku na 30 sklenic pro Novákovi. (receipt ${stamp})` };
  const form = new FormData();
  form.append("field-0", sent.name);
  form.append("field-1", sent.email);
  form.append("field-2", sent.ico);
  form.append("field-3", sent.message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `receipts form: HTTP ${res.status}`);
  let row, lead;
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const t = await post("/webhook/tables-test", {});
    lead = (t.json?.leads || []).find((r) => r.email === sent.email);
    const fresh = (t.json?.receipts || []).filter((r) => !known.has(r.id));
    row = lead ? fresh[fresh.length - 1] : undefined;
    if (row) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(!!row, "receipts form: no new uctenky row");
  if (!row) return;
  check(row.path === "rules" && row.reason === "ai_off" && row.prompt === "", `receipts form: ${C(row)}`);
  const values = Object.values(row).map(String).join("\n");
  for (const s of [sent.name, sent.email, sent.ico, sent.message, stamp, "Novák", lead?.firma].filter(Boolean)) check(!values.includes(s), `receipts form: the receipt row holds "${s}"`);
  // Seal today as the cron job would tomorrow at 00:31 UTC.
  const date = row.createdAt.slice(0, 10);
  const now = new Date(Date.parse(`${date}T00:00:00.000Z`) + 86400000 + 31 * 60000).toISOString();
  const s = await post("/webhook/pecet-test", { date, prev_root: ZERO, now });
  check(s.status === 200, `receipts seal: HTTP ${s.status}`);
  const body = s.json || {};
  // A uctenky left by an older build with other column types would turn every row invalid (section 4.1).
  check(body.day?.invalid === 0, `receipts seal: invalid ${body.day?.invalid}, ids ${C(body.invalid_ids)}`);
  const receipts = (body.receipts_file?.receipts || []).map((e) => e.receipt);
  const mine = receipts.find((r) => r.n === row.id && r.t === row.createdAt);
  check(!!mine, `receipts seal: receipt ${row.id} is not in the day`);
  const want = expectDay(date, ZERO, receipts, body.day?.invalid ?? 0);
  check(body.day_file === want.day_file, "receipts seal: the day file differs from the one recomputed here");
  check(C(body.receipts_file?.receipts.map((e) => e.entry_hash)) === C(want.entry_hashes), "receipts seal: entry hashes differ");
  check(!(body.day_file + JSON.stringify(body.receipts_file)).includes(stamp), "receipts seal: the submitted text reached a public file");
  writeFileSync(join(ROOT, "test", "out", "e2e-receipts.json"), JSON.stringify({ row, seal: body }, null, 2) + "\n");
  console.log(`receipts form                ${res.status}  receipt ${row.id} at ${row.createdAt}; ${date} sealed: ${body.day?.count} receipts, root ${String(body.day?.root).slice(0, 12)}`);
}

// One real form submission on a --sheets-fail build (both Google Sheets copies fail, and nothing else changes) or on
// a --sheets-local build (both copies reach the owner's local test files: no alert at all).
async function runSheetsForm(mode) {
  const flag = `--sheets-${mode}`;
  const probe = await post("/webhook/lead-test", { ...leads[0].input });
  if (probe.json?.aiEnabled !== false) {
    failures.push(`${flag}: lead-test reports aiEnabled true; build with npm run build -- --test --no-ai ${flag} and load it with node scripts/load.js --test`);
    return;
  }
  if (mode === "local") {
    // The loaded build is the one just written to test/out/workflows: check it points at the test files, not elsewhere.
    const node = JSON.parse(readFileSync(join(ROOT, "test", "out", "workflows", "1-prijem.json"), "utf8")).nodes.find((n) => n.name === "Nastavení");
    const config = JSON.parse(node.parameters.assignments.assignments[0].value);
    if (config.sheetsPrivateId !== LOCAL_TEST_SHEETS.sheetsPrivateId || config.sheetsPublicId !== LOCAL_TEST_SHEETS.sheetsPublicId) {
      failures.push(`${flag}: test/out/workflows is not a --sheets-local build; build with npm run build -- --test --no-ai ${flag} and load it with node scripts/load.js --test`);
      return;
    }
    return runSheetsLocal();
  }
  const before = await post("/webhook/tables-test", {});
  const knownReceipts = new Set((before.json?.receipts || []).map((r) => r.id));
  const knownMail = new Set((before.json?.outbox || []).map((m) => m.id));
  const stamp = String(Date.now());
  const sent = { name: "Sheets Testová", email: `sheets.test+${stamp}@example.com`, ico: "27082440", message: `Dobrý den, prosíme o nabídku na 12 váz. (sheets ${stamp})` };
  const form = new FormData();
  form.append("field-0", sent.name);
  form.append("field-1", sent.email);
  form.append("field-2", sent.ico);
  form.append("field-3", sent.message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `sheets-fail form: HTTP ${res.status}`);
  let lead, receipt, mail = [], alerts = [];
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const t = await post("/webhook/tables-test", {});
    lead = (t.json?.leads || []).find((r) => r.email === sent.email);
    const fresh = (t.json?.receipts || []).filter((r) => !knownReceipts.has(r.id));
    receipt = lead ? fresh[fresh.length - 1] : undefined;
    mail = (t.json?.outbox || []).filter((m) => !knownMail.has(m.id));
    alerts = receipt ? mail.filter((m) => m.druh === "chyba" && String(m.predmet).startsWith("Kopie do Google Sheets se nezapsala") && String(m.predmet).endsWith(`účtenka č. ${receipt.id}`)) : [];
    if (alerts.length >= 2) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // A moment more, so a late third alert or an error-workflow alert would show up too.
  await new Promise((r) => setTimeout(r, 3000));
  mail = ((await post("/webhook/tables-test", {})).json?.outbox || []).filter((m) => !knownMail.has(m.id));
  alerts = receipt ? mail.filter((m) => m.druh === "chyba" && String(m.predmet).endsWith(`účtenka č. ${receipt.id}`)) : [];
  check(!!lead, "sheets-fail: no row for this run in the leads table");
  check(!!receipt, "sheets-fail: no new uctenky row");
  check(mail.some((m) => m.druh === "zákazník" && m.komu === sent.email), "sheets-fail: no customer e-mail in the outbox table");
  check(mail.some((m) => m.druh === "tým" && String(m.text).includes(`(sheets ${stamp})`)), "sheets-fail: no team e-mail in the outbox table");
  const sheets = alerts.map((m) => /: (soukromý|veřejný) list,/.exec(m.predmet)?.[1]).sort();
  check(C(sheets) === C(["soukromý", "veřejný"]), `sheets-fail: alerts ${C(alerts.map((m) => m.predmet))}`);
  check(!mail.some((m) => m.druh === "chyba" && String(m.predmet).startsWith("Chyba v automatizaci")), "sheets-fail: the error workflow fired (the run failed)");
  const values = alerts.map((m) => Object.values(m).map(String).join("\n")).join("\n");
  for (const s of [sent.name, sent.email, sent.ico, sent.message, stamp].filter(Boolean)) check(!values.includes(s), `sheets-fail: an alert holds "${s}"`);
  const errorLine = (alerts[0]?.text ?? "").split("\n").find((l) => l.startsWith("Chyba:")) ?? "";
  console.log(`sheets-fail form             ${res.status}  lead ${lead ? "stored" : "missing"}, receipt ${receipt?.id ?? "missing"}, alerts ${alerts.length} (${sheets.join(", ")}); ${errorLine.slice(0, 90)}`);
}

// The --sheets-local half: one form submission whose two copies go to the real test files. Only the run's own
// tables are checked here (the test files are read by a person, or by the clean-up later): the lead and its receipt
// stored, no copy alert and no error-workflow alert after the copies had time to finish.
async function runSheetsLocal() {
  const before = await post("/webhook/tables-test", {});
  const knownReceipts = new Set((before.json?.receipts || []).map((r) => r.id));
  const knownMail = new Set((before.json?.outbox || []).map((m) => m.id));
  const stamp = String(Date.now());
  const sent = { name: "Sheets Testová", email: `sheets.local+${stamp}@example.com`, ico: "27082440", message: `Dobrý den, prosíme o nabídku na 12 váz. (sheets-local ${stamp})` };
  const form = new FormData();
  form.append("field-0", sent.name);
  form.append("field-1", sent.email);
  form.append("field-2", sent.ico);
  form.append("field-3", sent.message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `sheets-local form: HTTP ${res.status}`);
  let lead, receipt;
  for (const until = Date.now() + 60_000; Date.now() < until && !receipt;) {
    const t = await post("/webhook/tables-test", {});
    lead = (t.json?.leads || []).find((r) => r.email === sent.email);
    const fresh = (t.json?.receipts || []).filter((r) => !knownReceipts.has(r.id));
    receipt = lead ? fresh[fresh.length - 1] : undefined;
    if (!receipt) await new Promise((r) => setTimeout(r, 1000));
  }
  // The copies run last; give both Google calls time to answer (or to fail and leave an alert).
  await new Promise((r) => setTimeout(r, 15_000));
  const mail = ((await post("/webhook/tables-test", {})).json?.outbox || []).filter((m) => !knownMail.has(m.id));
  const alerts = mail.filter((m) => m.druh === "chyba");
  check(!!lead, "sheets-local: no row for this run in the leads table");
  check(!!receipt, "sheets-local: no new uctenky row");
  check(alerts.length === 0, `sheets-local: alerts ${C(alerts.map((m) => `${m.predmet} | ${String(m.text ?? "").split("\n").find((l) => l.startsWith("Chyba:")) ?? ""}`))}`);
  console.log(`sheets-local form            ${res.status}  lead ${lead ? "stored" : "missing"}, receipt ${receipt?.id ?? "missing"}, alerts ${alerts.length}; look for receipt ${receipt?.id} in both test files and ${sent.email} in the private one`);
}

// One real form submission on a --salesforce-fail build (Salesforce refuses the Lead: one alert row, nothing else
// changes) or on a --salesforce build (a real Lead in the owner's org: no alert at all).
async function runSalesforceForm(mode) {
  const flag = mode === "fail" ? "--salesforce-fail" : "--salesforce";
  const probe = await post("/webhook/lead-test", { ...leads[0].input });
  if (probe.json?.aiEnabled !== false) {
    failures.push(`${flag}: lead-test reports aiEnabled true; build with npm run build -- --test --no-ai ${flag} and load it with node scripts/load.js --test`);
    return;
  }
  // The loaded build is the one just written to test/out/workflows: check it is the right one before submitting.
  const text = readFileSync(join(ROOT, "test", "out", "workflows", "1-prijem.json"), "utf8");
  const node = JSON.parse(text).nodes.find((n) => n.name === "Nastavení");
  const config = JSON.parse(node.parameters.assignments.assignments[0].value);
  if (config.salesforceEnabled !== true || text.includes(SALESFORCE_FAIL_FIELD) !== (mode === "fail")) {
    failures.push(`${flag}: test/out/workflows is not a ${flag} build; build with npm run build -- --test --no-ai ${flag} and load it with node scripts/load.js --test`);
    return;
  }
  const before = await post("/webhook/tables-test", {});
  const knownReceipts = new Set((before.json?.receipts || []).map((r) => r.id));
  const knownMail = new Set((before.json?.outbox || []).map((m) => m.id));
  const stamp = String(Date.now());
  const sent = { name: "Salesforce Testová", email: `salesforce.${mode}+${stamp}@example.com`, ico: "27082440", message: `Dobrý den, prosíme o nabídku na 12 váz. (salesforce-${mode} ${stamp})` };
  const form = new FormData();
  form.append("field-0", sent.name);
  form.append("field-1", sent.email);
  form.append("field-2", sent.ico);
  form.append("field-3", sent.message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `${flag} form: HTTP ${res.status}`);
  let lead, receipt;
  for (const until = Date.now() + 60_000; Date.now() < until && !receipt;) {
    const t = await post("/webhook/tables-test", {});
    lead = (t.json?.leads || []).find((r) => r.email === sent.email);
    const fresh = (t.json?.receipts || []).filter((r) => !knownReceipts.has(r.id));
    receipt = lead ? fresh[fresh.length - 1] : undefined;
    if (!receipt) await new Promise((r) => setTimeout(r, 1000));
  }
  // The Salesforce branch runs last: give the sign-in and the create time to answer (or to fail and leave an alert).
  let mail = [];
  let alerts = [];
  for (const until = Date.now() + 30_000; Date.now() < until;) {
    mail = ((await post("/webhook/tables-test", {})).json?.outbox || []).filter((m) => !knownMail.has(m.id));
    alerts = mail.filter((m) => m.druh === "chyba");
    if (mode === "fail" && alerts.length > 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // A moment more, so a late second alert or an error-workflow alert would show up too.
  await new Promise((r) => setTimeout(r, 3000));
  mail = ((await post("/webhook/tables-test", {})).json?.outbox || []).filter((m) => !knownMail.has(m.id));
  alerts = mail.filter((m) => m.druh === "chyba");
  check(!!lead, `${flag}: no row for this run in the leads table`);
  check(!!receipt, `${flag}: no new uctenky row`);
  check(mail.some((m) => m.druh === "zákazník" && m.komu === sent.email), `${flag}: no customer e-mail in the outbox table`);
  check(mail.some((m) => m.druh === "tým" && String(m.text).includes(`(salesforce-${mode} ${stamp})`)), `${flag}: no team e-mail in the outbox table`);
  const errorLine = (alerts[0]?.text ?? "").split("\n").find((l) => l.startsWith("Chyba:")) ?? "";
  const leadName = receipt ? `Poptávka č. ${receipt.id} (${String(receipt.createdAt).slice(0, 10)})` : "?";
  if (mode === "fail") {
    check(alerts.length === 1 && alerts[0].predmet === `Záznam v Salesforce se nevytvořil: účtenka č. ${receipt?.id}`, `${flag}: alerts ${C(alerts.map((m) => m.predmet))}`);
    const values = alerts.map((m) => Object.values(m).map(String).join("\n")).join("\n");
    for (const s of [sent.name, sent.email, sent.ico, sent.message, stamp, "Alza", leadName].filter(Boolean)) check(!values.includes(s), `${flag}: an alert holds "${s}"`);
    console.log(`salesforce-fail form         ${res.status}  lead ${lead ? "stored" : "missing"}, receipt ${receipt?.id ?? "missing"}, alerts ${alerts.length}; ${errorLine.slice(0, 120)}`);
  } else {
    check(alerts.length === 0, `${flag}: alerts ${C(alerts.map((m) => `${m.predmet} | ${String(m.text ?? "").split("\n").find((l) => l.startsWith("Chyba:")) ?? ""}`))}`);
    console.log(`salesforce form              ${res.status}  lead ${lead ? "stored" : "missing"}, receipt ${receipt?.id ?? "missing"}, alerts ${alerts.length}; look for the Lead "${leadName}" in the org`);
  }
}

/**
 * Before any AI lead of a --shield mode: test/out/workflows must be the build the mode needs (shieldBuildProblems),
 * and lead-test must answer, for a rules-only probe with no personal data, with AI on and that file's workflow
 * version, so the loaded build is that file and its Claude node posts to the stub. --shield also needs the filter
 * service on 8077 with the same filter version. Returns { config } or null (the failures say why).
 */
async function shieldPreflight(flag) {
  const down = flag === "--shield-down";
  const how = `build with node scripts/build.js --test --claude-stub ${STUB_PORT}${down ? " --shield-down" : ""} and load it with node scripts/load.js --test`;
  const file = join(ROOT, "test", "out", "workflows", "1-prijem.json");
  if (!existsSync(file)) {
    failures.push(`${flag}: test/out/workflows/1-prijem.json is missing; ${how}`);
    return null;
  }
  const wf = JSON.parse(readFileSync(file, "utf8"));
  const node = (name) => wf.nodes.find((n) => n.name === name);
  const config = JSON.parse(node("Nastavení").parameters.assignments.assignments[0].value);
  const filter = JSON.parse(readFileSync(join(ROOT, "server", "shield", "SOURCE.json"), "utf8")).filter;
  const problems = shieldBuildProblems({ config, node }, { down, filter });
  if (problems.length) {
    failures.push(`${flag}: test/out/workflows is not the build this needs (${problems.join("; ")}); ${how}`);
    return null;
  }
  const probe = await post("/webhook/lead-test", { name: "Sonda Testová", email: "sonda.test@example.com", message: "Dobrý den, prosíme o cenovou nabídku na 10 sklenic.", consent: true, ai: false });
  const j = probe.json || {};
  if (probe.status !== 200 || j.aiEnabled !== true || !("shield" in j) || j.receipt?.workflow !== config.versions.workflow) {
    failures.push(`${flag}: lead-test does not answer as test/out/workflows (aiEnabled ${j.aiEnabled}, workflow ${String(j.receipt?.workflow).slice(0, 12)}, file ${config.versions.workflow.slice(0, 12)}); ${how}`);
    return null;
  }
  if (!down) {
    let health = null;
    try {
      const res = await fetch(`${SHIELD_URL}/v1/health`, { signal: AbortSignal.timeout(3000) });
      health = res.ok ? await res.json() : null;
    } catch { health = null; }
    if (!health) {
      failures.push(`${flag}: the personal-data filter does not answer on ${SHIELD_URL}/v1/health; start it with npm run shield (or npm start) and run again`);
      return null;
    }
    if (health.filter !== filter) {
      failures.push(`${flag}: the filter on ${SHIELD_URL} runs another version (${String(health.filter).slice(0, 12)}, SOURCE.json ${filter.slice(0, 12)}); restart npm run shield`);
      return null;
    }
  }
  console.log(`${flag.padEnd(28)} build ok: filter ${config.shieldUrl}, Claude stub ${STUB_URL}, workflow ${config.versions.workflow.slice(0, 12)}`);
  return { config };
}

/** The filter service's own hide of a lead's message (as the workflow sends it: normalised, then hideRequest()). */
async function shieldHide(message) {
  const req = hideRequest(normalizeLead({ message }, new Date().toISOString()).lead.message);
  const res = await fetch(`${SHIELD_URL}/v1/hide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) });
  const body = await res.json().catch(() => null);
  if (res.status !== 200 || typeof body?.text !== "string") throw new Error(`the filter answered ${res.status} to a hide`);
  return { lang: req.lang, text: body.text, held: body.held || {}, kinds: body.kinds || [] };
}

async function startShieldStub(flag) {
  try {
    return await startStub({ port: STUB_PORT });
  } catch (err) {
    failures.push(`${flag}: cannot start the Claude stub on ${STUB_HOST}:${STUB_PORT} (${err.code || err.message}); stop whatever listens there (a node test/claude-stub.js?) and run again`);
    return null;
  }
}

// --shield: six lead-test leads and one form lead through the filter and the stub, then the checks (1) to (7).
async function runShield() {
  const all = [...SHIELD_LEADS, SHIELD_FORM];
  const hides = new Map();
  try {
    for (const lead of all) hides.set(lead.id, await shieldHide(lead.input.message));
  } catch (err) {
    failures.push(`--shield: ${err.message}; is npm run shield still running?`);
    return;
  }
  const stub = await startShieldStub("--shield");
  if (!stub) return;
  const out = [];
  let stored = {};
  try {
    for (const lead of SHIELD_LEADS) {
      const t0 = Date.now();
      const r = await post("/webhook/lead-test", { ...lead.input, ai: true });
      const ms = Date.now() - t0;
      const j = r.json || {};
      const where = `shield/${lead.id}`;
      out.push({ id: lead.id, status: r.status, ms, result: j });
      check(r.status === 200, `${where}: HTTP ${r.status} ${r.text ?? ""}`.slice(0, 300));
      failures.push(...shieldResultProblems(where, j, lead, hides.get(lead.id)));
      console.log(`${where.padEnd(28)} ${r.status} ${String(ms).padStart(5)} ms  ${j.triage?.category ?? "-"}/${j.triage?.priority ?? "-"}/${j.triage?.language ?? "-"}  ${j.source ?? ""}  filter ${(j.shield?.kinds || []).join(",")} x${j.shield?.count ?? 0}${j.shield?.leftover ? ", leftover" : ""}`);
    }
    stored = await runShieldForm();
    // A moment more, so a late request would be recorded too.
    await wait(1000);
  } finally {
    await stub.close();
  }
  const requests = stub.requests.slice();
  failures.push(...leakProblems(requests, all));
  failures.push(...inquiryProblems(requests, all.map((lead) => ({ id: lead.id, text: hides.get(lead.id).text }))));
  failures.push(...retryProblems(requests));
  failures.push(...systemProblems(requests));
  failures.push(...storedProblems("shield/form", stored, SHIELD_FORM, hides.get(SHIELD_FORM.id)));
  writeFileSync(join(ROOT, "test", "out", "e2e-shield.json"), JSON.stringify({ leads: out, form: stored, stubRequests: requests.length }, null, 2) + "\n");
  console.log(`shield stub                  ${requests.length} requests (${requests.map((r) => r.status).join(" ")}), recorded in ${stub.file.replace(/\\/g, "/").replace(`${ROOT.replace(/\\/g, "/")}/`, "")}`);
}

// The --shield form lead, the way --form submits: its stored row, team e-mail and receipt row.
async function runShieldForm() {
  const before = await post("/webhook/tables-test", {});
  const known = new Set((before.json?.receipts || []).map((r) => r.id));
  const email = `filtr.test+${Date.now()}@example.com`;
  const form = new FormData();
  form.append("field-0", SHIELD_FORM.input.name);
  form.append("field-1", email);
  form.append("field-2", "");
  form.append("field-3", SHIELD_FORM.input.message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `shield/form: HTTP ${res.status}`);
  let row, team, receipt;
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const t = await post("/webhook/tables-test", {});
    row = (t.json?.leads || []).find((r) => r.email === email);
    team = (t.json?.outbox || []).find((m) => m.druh === "tým" && String(m.text).includes(`E-mail: ${email}`));
    const fresh = (t.json?.receipts || []).filter((r) => !known.has(r.id));
    receipt = row ? fresh[fresh.length - 1] : undefined;
    if (row && team && receipt) break;
    await wait(1000);
  }
  console.log(`shield/form                  ${res.status}  row ${row ? "stored" : "missing"}, team ${team ? "yes" : "no"}, receipt ${receipt?.id ?? "missing"}`);
  return { row, team, receipt };
}

/**
 * --shield-down, the stored path: a lead sent through the real form while the filter port is closed. lead-test stores
 * nothing, so only this run reaches "Zapiš účtenku": the receipt must have the reason filter_down, and the filter's
 * alert (Filtr selhal?, Upozornění (filtr)) must put one "chyba" row into odchozi_posta that names that receipt and
 * the failure code and holds none of the lead's values. Then report-test must count such a receipt.
 */
async function runFilterDownAlert() {
  const stamp = String(Date.now());
  const name = "Bohdana Zkušební";
  const email = `bohdana.zkusebni+${stamp}@example.com`;
  const message = `Dobrý den, jmenuji se ${name}, poptávám 6 karaf na adresu Vzorová 8, Brno. (e2e ${stamp})`;
  const before = await post("/webhook/tables-test", {});
  const knownMail = new Set((before.json?.outbox || []).map((m) => m.id));
  const knownReceipts = new Set((before.json?.receipts || []).map((r) => r.id));
  const form = new FormData();
  form.append("field-0", name);
  form.append("field-1", email);
  form.append("field-2", "27082440");
  form.append("field-3", message);
  form.append("field-4", JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]));
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  check(res.ok, `shield-down/form: HTTP ${res.status}`);
  let row, receipt, alerts = [];
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const t = await post("/webhook/tables-test", {});
    row = (t.json?.leads || []).find((r) => r.email === email);
    receipt = (t.json?.receipts || []).filter((r) => !knownReceipts.has(r.id)).find((r) => r.reason === "filter_down");
    alerts = (t.json?.outbox || []).filter((m) => !knownMail.has(m.id) && m.druh === "chyba" && String(m.predmet).startsWith("Filtr osobních údajů"));
    if (row && receipt && alerts.length) break;
    await wait(1000);
  }
  check(!!row && row.trideni === "pravidla", `shield-down/form: lead row ${row ? `sorted by ${row.trideni}` : "missing"} (want pravidla)`);
  check(!!receipt, "shield-down/form: no new receipt with the reason filter_down");
  check(alerts.length === 1, `shield-down/form: ${alerts.length} filter alert row(s) in odchozi_posta (want 1)`);
  const alert = alerts[0];
  if (alert && receipt) {
    check(alert.predmet === `Filtr osobních údajů neodpověděl: účtenka č. ${receipt.id}`, `shield-down/form: alert subject "${alert.predmet}"`);
    check(String(alert.text).split("\n")[1] === "Důvod: služba neodpověděla (filter_down: request_failed)", `shield-down/form: alert reason line "${String(alert.text).split("\n")[1]}"`);
    const leaked = [name, "Bohdana", "Zkušební", email, stamp, "Vzorová", "karaf"].filter((v) => JSON.stringify(alert).includes(v));
    check(leaked.length === 0, `shield-down/form: the alert holds lead values: ${leaked.join(", ")}`);
  }
  // The 07:30 report counts filter_down receipts of its window; report-test takes made-up rows and receipts.
  const now = "2026-11-02T06:30:00.000Z";
  const rep = await post("/webhook/report-test", {
    rows: [{ prijato: "2026-11-02T05:00:00.000Z", jmeno: "Test", kategorie: "dotaz", priorita: "nízká", shrnuti: "otázka" }],
    receipts: [{ reason: "filter_down", createdAt: "2026-11-02T05:00:01.000Z" }, { reason: "ai_off", createdAt: "2026-11-02T05:00:02.000Z" }],
    now,
  });
  const report = rep.json?.report || {};
  check(report.filterDown === 1 && String(report.subject).endsWith("filtr osobních údajů selhal u 1 poptávky"), `shield-down/report: filterDown ${report.filterDown}, subject "${report.subject}"`);
  console.log(`shield-down/form             ${res.status}  row ${row ? row.trideni : "missing"}, receipt ${receipt ? `č. ${receipt.id} ${receipt.reason}` : "missing"}, ${alerts.length} alert(s); report counts ${report.filterDown ?? "-"}`);
}

// --shield-down: two AI leads whose filter does not answer, one hanging (the test listens on the build's filter port
// and never answers) and one on the closed port. The rules sort both, and the stub hears nothing.
async function runShieldDown() {
  const port = Number(new URL(SHIELD_DOWN_URL).port);
  let filter;
  try {
    filter = await startHangingFilter({ port });
  } catch (err) {
    failures.push(`--shield-down: cannot listen on ${SHIELD_DOWN_URL} (${err.code || err.message}) to hold the filter's requests; stop whatever listens there and run again`);
    return;
  }
  const stub = await startShieldStub("--shield-down");
  if (!stub) {
    await filter.close();
    return;
  }
  try {
    for (const lead of SHIELD_DOWN_LEADS) {
      // The closed-port lead: the hanging filter stops listening, so the connection is refused.
      if (lead.filter === "closed") await filter.close();
      const seen = filter.calls.length;
      const t0 = Date.now();
      const r = await post("/webhook/lead-test", { ...lead.input, ai: true });
      const ms = Date.now() - t0;
      const j = r.json || {};
      const where = `shield-down/${lead.id}`;
      const calls = filter.calls.slice(seen);
      // n8n's give-up reaches this side as a socket close a moment later: wait up to a second for each one.
      for (let i = 0; i < 50 && calls.some((c) => c.dropped === null); i++) await wait(20);
      check(r.status === 200, `${where}: HTTP ${r.status} ${r.text ?? ""}`.slice(0, 300));
      failures.push(...shieldDownProblems(where, j, lead.input));
      failures.push(...(lead.filter === "hanging" ? hangProblems(where, { ms, calls }) : refusedProblems(where, { ms })));
      const tries = lead.filter === "hanging" ? `, ${calls.length} hide tries held ${calls.map((c) => (c.dropped === null ? "?" : c.dropped - c.arrived)).join(" and ")} ms` : ", port closed";
      console.log(`${where.padEnd(28)} ${r.status} ${String(ms).padStart(5)} ms  ${j.triage?.category ?? "-"}/${j.triage?.priority ?? "-"}  ${j.source ?? ""} (${j.ai?.reason ?? ""}), receipt ${j.receipt?.reason ?? "-"}${tries}`);
    }
    await runFilterDownAlert();
    // A moment more, so a late request would be recorded too.
    await wait(2000);
  } finally {
    await filter.close();
    await stub.close();
  }
  check(stub.requests.length === 0, `--shield-down: the stub got ${stub.requests.length} request(s); with the filter down nothing may reach Claude`);
  console.log(`shield-down stub             ${stub.requests.length} requests`);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  for (const free of ["--receipts", ...ONE_BUILD]) {
    if (args.has(free) && (args.has("--ai") || args.has("--form"))) throw new Error(`${free} runs on a build with AI off; run --ai and --form separately`);
  }
  if (ONE_BUILD.filter((f) => args.has(f)).length > 1) throw new Error(`${ONE_BUILD.join(", ")} each need their own build; run them separately`);
  // The filter modes need their own build (the Claude stub, the filter on or down) and a stub that hears only them.
  for (const mode of SHIELD_MODES) {
    const others = ["--ai", "--form", "--receipts", ...ONE_BUILD, ...SHIELD_MODES.filter((m) => m !== mode)].filter((f) => args.has(f));
    if (args.has(mode) && others.length) throw new Error(`${mode} needs its own build and runs alone; run ${others.join(", ")} separately`);
  }
  const shieldMode = SHIELD_MODES.find((m) => args.has(m));
  mkdirSync(join(ROOT, "test", "out"), { recursive: true });
  const probe = await post("/webhook/lead-test", {});
  if (probe.status === 404) {
    console.error("The test webhooks are off. Run npm run load:test first (and npm run load afterwards).");
    process.exit(1);
  }
  // The build check comes before any lead, so a wrong build is refused before anything could reach a real API.
  if (shieldMode && !(await shieldPreflight(shieldMode))) {
    console.error(`\n${failures.length} failed:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  await runLeads(false);
  if (args.has("--ai")) await runLeads(true);
  await runReport();
  await runProbes();
  await runSeal();
  if (args.has("--form")) await runForm();
  if (args.has("--receipts")) await runReceiptsForm();
  if (args.has("--sheets-fail")) await runSheetsForm("fail");
  if (args.has("--sheets-local")) await runSheetsForm("local");
  if (args.has("--salesforce-fail")) await runSalesforceForm("fail");
  if (args.has("--salesforce")) await runSalesforceForm("live");
  if (args.has("--shield")) await runShield();
  if (args.has("--shield-down")) await runShieldDown();
  if (failures.length) {
    console.error(`\n${failures.length} failed:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\nall checks passed");
}

// Run only as a script: the unit tests import the checks above.
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) await main();
