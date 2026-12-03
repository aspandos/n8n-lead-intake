import { escapeHtml, ARES_LABEL, CATEGORY_LABEL, PRIORITY_LABEL } from "./emails.js";
import { createdAtToT, reasonLabel } from "./receipts.js";
import { sheetsOn } from "./sheets.js";

// The page the public demo shows right after a submission (an n8n Form node in "completion" mode). n8n renders the
// message as sanitised HTML that still allows links, images and iframes, so every value that comes from the visitor
// or the AI is escaped here first. The demo plays both sides: the visitor sees the reply draft that, in real use,
// only the team would get to review.
// n8n strips classes and styles from the message, so its look comes from src/nodes/visitor.css, which selects by
// element: a table of results (th label, span for the English gloss), an h2 and a pre for the draft, notes as
// p with the English in i. Czech leads, English follows in grey.

const ERROR_TEXT = {
  consent_missing: ["Chybí souhlas se zpracováním.", "Consent is missing."],
  message_missing: ["Zpráva je prázdná.", "The message is empty."],
};
const CATEGORY_EN = { poptavka: "an inquiry (quote or order)", reklamace: "a complaint", dotaz: "a question", spam: "spam" };
const PRIORITY_EN = { vysoka: "high", stredni: "medium", nizka: "low" };
const LANGUAGE = { cs: ["čeština", "Czech"], en: ["angličtina", "English"], other: ["jiný jazyk", "another language"] };
const ARES_EN = {
  not_found: "ID not found in ARES",
  error: "ARES did not respond",
  invalid: "invalid company ID",
  skipped: "no company ID given",
};

/**
 * escapeHtml, and a literal backslash-n kept as text: n8n turns "\n" in the message into a line break after
 * sanitising it (handleNewlines), so "C:\new" would lose its "\n". The empty span splits the pair.
 */
const esc = (value) => escapeHtml(value).replace(/\\n/g, "\\<span></span>n");

function firmText(ares = {}) {
  if (ares.status !== "found" && ares.status !== "closed") {
    const status = ARES_EN[ares.status] ? ares.status : "skipped";
    return `${ARES_LABEL[status]} (${ARES_EN[status]})`;
  }
  // A firm in liquidation has "v likvidaci" in its name already; a sole trader's name is not shown.
  if (ares.person) {
    const state = ares.status === "closed" ? ", podnikání ukončeno (business closed)" : ares.liquidation ? ", v likvidaci (in liquidation)" : "";
    return `podnikající fyzická osoba (sole trader)${state}`;
  }
  return `${ares.firm}${ares.seat ? `, ${ares.seat}` : ""}${ares.status === "closed" ? " (zanikla, dissolved)" : ""}`;
}

// Labels are the page's own text; values are escaped.
const row = (cs, en, value) => `<tr><th>${cs}<span>${en}</span></th><td>${esc(value)}</td></tr>`;
const note = (cs, en) => `<p>${cs}<br><i>${en}</i></p>`;
const link = (href, cs, en) => `<p><a href="${href}">${cs} <i>${en}</i></a></p>`;

/**
 * The stored receipt row ("Zapiš účtenku": the uctenky columns plus id and createdAt) as what the box shows, or null
 * when it has no usable number or time. Date and time are UTC, built with getUTC* only: the server's task runner runs
 * in UTC and the local one in Prague time, so a local-time method would show another day in the two places.
 */
function receiptForBox(receipt) {
  if (!receipt || typeof receipt !== "object" || !Number.isSafeInteger(receipt.id) || receipt.id < 1) return null;
  const t = createdAtToT(receipt.createdAt);
  if (!t) return null;
  const d = new Date(Date.parse(t));
  const two = (n) => String(n).padStart(2, "0");
  return {
    ...receipt,
    date: t.slice(0, 10),
    when: `${d.getUTCDate()}. ${d.getUTCMonth() + 1}. ${d.getUTCFullYear()} ${d.getUTCHours()}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`,
  };
}

/**
 * The "Rozhodnutí / Decision" box (DESIGN-RECEIPTS.md section 10): enum labels, a model id and hex only, no AI text.
 * `overview`: the public Google Sheets overview is on, so the box says the receipt's row shows there at once.
 */
function decisionBox(r, overview = false) {
  const claude = r.path === "claude";
  const [reasonCs, reasonEn] = reasonLabel(r.reason);
  return (
    "<h2>Rozhodnutí<span>decision</span></h2>" +
    "<table>" +
    row("Účtenka", "receipt", `č. ${r.id}, ${r.when} (UTC)`) +
    row("Třídění", "sorted by", claude ? `Claude (${r.model})` : "pevná pravidla (fixed rules)") +
    (claude ? "" : row("Důvod", "why the rules", `${reasonCs} (${reasonEn})`)) +
    row("Verze promptu", "prompt version", r.prompt ? String(r.prompt).slice(0, 12) : "bez volání AI (no AI call)") +
    row("Verze workflow", "workflow version", String(r.workflow ?? "").slice(0, 12)) +
    row("Záložní model", "fallback model", r.fallback === true ? "ano (yes)" : "ne (no)") +
    "</table>" +
    note(
      "Účtenka neobsahuje text zprávy, IČO ani název firmy. Po půlnoci UTC se zapečetí s ostatními účtenkami dne a otisk dne se ukotví v Bitcoinu; na stránce /overeni zůstane 7 dní.",
      "The receipt holds no message text, IČO or firm name. After midnight UTC it is sealed with the day's other receipts and the day's hash is anchored in Bitcoin; it stays on /overeni for 7 days.",
    ) +
    (overview
      ? note(
        "Hodina, druh zprávy, priorita a způsob třídění se za pár sekund objeví i ve veřejném přehledu v Google Sheets.",
        "The hour, category, priority and how it was sorted also appear in the public overview in Google Sheets within seconds.",
      )
      : "") +
    // The fragment is built from the UTC date and the row number only (digits and hyphens).
    link(`/overeni#u-${r.date}-${r.id}`, "Ověřit účtenku", "Check the receipt")
  );
}

/**
 * { title, message } for the completion page: the triage of the lead, or why it was not processed. `receipt` is the
 * row "Zapiš účtenku" stored; with it the page gets the decision box, and the "Třídění" row moves into the box.
 */
export function visitorPage(result, receipt = null) {
  if (!result || result.rejected) {
    const codes = result?.errors?.length ? result.errors : ["unknown"];
    const items = codes.map((code) => {
      const [cs, en] = ERROR_TEXT[code] || (code === "unknown" ? ["Neznámá chyba.", "Unknown error."] : [code, ""]);
      return `<li>${esc(cs)}${en ? ` <i>${esc(en)}</i>` : ""}</li>`;
    });
    return {
      title: "Zprávu se nepodařilo zpracovat",
      message:
        "<p><i>Your message could not be processed.</i></p>" +
        `<ul>${items.join("")}</ul>` +
        note("Zkuste to prosím znovu.", "Please try again.") +
        link("/form/poptavka", "Zpět na formulář", "Back to the form"),
    };
  }
  const t = result.triage;
  const category = CATEGORY_LABEL[t.category] ?? t.category;
  const priority = PRIORITY_LABEL[t.priority] ?? t.priority;
  const [langCs, langEn] = LANGUAGE[t.language] ?? [t.language, t.language];
  const ai = result.source === "ai";
  const box = receiptForBox(receipt);
  const lead = `<p><i>Sorted as ${CATEGORY_EN[t.category] ?? esc(t.category)}, ${PRIORITY_EN[t.priority] ?? esc(t.priority)} priority.</i></p>`;
  const table =
    "<table>" +
    // Without the AI the rules have no summary, only the message's first sentence.
    (ai ? row("Shrnutí", "summary", t.summary) : row("Začátek zprávy", "start of the message", t.summary)) +
    row("Firma podle ARES", "company in ARES", firmText(result.ares)) +
    row("Jazyk", "language", `${langCs} (${langEn})`) +
    // With a receipt, how the lead was sorted is in the decision box below.
    (box ? "" : row("Třídění", "sorted by", ai ? `Claude (${result.ai?.model || "AI"})` : "pevná pravidla, tentokrát bez AI (fixed rules, no AI this time)")) +
    "</table>";
  const draft = t.category === "spam"
    ? note("Spam se jen uloží s označením; tým ani zákazník žádný e-mail nedostane.", "Spam is only stored with a spam mark; neither the team nor the customer gets an e-mail.")
    : "<h2>Návrh odpovědi pro tým<span>reply draft for the team</span></h2>" +
      `<pre>${esc(t.reply_draft || "(žádný)")}</pre>` +
      note(
        "V ostrém provozu by tým dostal e-mail se shrnutím a tímto návrhem ke kontrole. Bez schválení týmem by zákazníkovi neodešel žádný text od AI.",
        "In real use the team would get an e-mail with this summary and draft to review. No AI text would reach the customer without the team's approval.",
      );
  // With the Google Sheets copy on (README.md), the closing note names its rows and their version history too.
  const sheets = sheetsOn(result.config, "private") || sheetsOn(result.config, "public");
  return {
    title: `Roztříděno: ${category}, priorita ${priority}`,
    message:
      lead + table + draft + (box ? decisionBox(box, sheetsOn(result.config, "public")) : "") +
      (sheets
        ? note('Na serveru ukázky se zprávy i účtenky mažou po 7 dnech; zůstávají jen denní souhrny bez obsahu zpráv. Řádky v Google Sheets se mažou také po 7 dnech, v historii verzí souborů ale zůstávají. <a href="/soukromi">Jak se zpracovávají údaje</a>', "The demo server deletes messages and receipts after 7 days; only daily summaries without message content stay. The Google Sheets rows are deleted after 7 days too, but stay in the files' version history.")
        : note('Na serveru ukázky se zprávy i účtenky mažou po 7 dnech; zůstávají jen denní souhrny bez obsahu zpráv. <a href="/soukromi">Jak se zpracovávají údaje</a>', "The demo server deletes messages and receipts after 7 days; only daily summaries without message content stay.")) +
      link("/form/poptavka", "Poslat další zprávu", "Send another message"),
  };
}
