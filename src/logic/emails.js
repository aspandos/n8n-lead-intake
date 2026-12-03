// E-mail texts. The customer always gets a fixed confirmation, never AI text; the AI reply draft goes only to
// the team, marked as a draft to review.

export const CATEGORY_LABEL = { poptavka: "poptávka", reklamace: "reklamace", dotaz: "dotaz", spam: "spam" };
export const PRIORITY_LABEL = { vysoka: "vysoká", stredni: "střední", nizka: "nízká" };
export const ARES_LABEL = {
  found: "firma nalezena",
  closed: "firma zanikla",
  not_found: "IČO v ARES není",
  error: "ARES neodpověděl",
  invalid: "neplatné IČO",
  skipped: "bez IČO",
};

export function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const br = (text) => escapeHtml(text).replace(/\n/g, "<br>");

// The personal-data filter's flags (DESIGN-SHIELD.md 4.5 and 4.6) in words for the team. The other flags stay as
// their codes. No commas in a label: the flags are listed with ", " between them.
const FILTER_FLAG_LABELS = {
  filter_leftover: "ve shrnutí nebo v návrhu odpovědi zůstala zástupná značka osobního údaje (filter_leftover)",
  filter_restore_failed: "filtr osobních údajů nevrátil údaje do shrnutí: shrnutí obsahuje zástupné značky (filter_restore_failed)",
  draft_standin_removed: "zástupné značky osobních údajů v návrhu odpovědi byly nahrazeny slovem (vynecháno) nebo (left out) (draft_standin_removed)",
};
const FILTER_DOWN_LABELS = {
  request_failed: "služba neodpověděla",
  bad_answer: "odpověď v nečekaném tvaru",
  version: "verze filtru neodpovídá workflow",
  leak_check: "skrytý text stále obsahoval některý z údajů",
};

/** Why the filter failed, in words, from its code (request_failed, http_503, version …). */
export function filterDownLabel(code) {
  const http = /^http_(\d{3})$/.exec(String(code ?? ""));
  return http ? `chyba HTTP ${http[1]}` : FILTER_DOWN_LABELS[code] || String(code ?? "");
}

/** A flag as the team reads it: the filter's flags in words, every other flag as its code. */
export function flagLabel(flag) {
  const text = String(flag ?? "");
  if (FILTER_FLAG_LABELS[text]) return FILTER_FLAG_LABELS[text];
  const down = /^ai_fallback: filter_down: ([a-z0-9_]+)$/.exec(text);
  if (!down) return text;
  return `filtr osobních údajů nefungoval (${filterDownLabel(down[1])}): k AI se nic neodeslalo a zprávu roztřídila pravidla (${text})`;
}

/**
 * Confirmation to the customer, in their language (Czech unless the inquiry is English). It never quotes the
 * submitted text: anyone can type someone else's address into a form, and an echo would let the form relay spam.
 */
export function customerEmail(lead, language, company) {
  const en = language === "en";
  const subject = en ? `We have received your message | ${company}` : `Vaši zprávu jsme přijali | ${company}`;
  const text = en
    ? `Hello,\n\nthank you for your message. We have received it and will reply within two working days.\n\nBest regards\n${company}`
    : `Dobrý den,\n\nděkujeme za Vaši zprávu. Přijali jsme ji a odpovíme do dvou pracovních dnů.\n\nS pozdravem\n${company}`;
  return { to: lead.email, subject, text, html: `<p>${br(text)}</p>` };
}

/** Notification to the team: who wrote, what ARES says, how it was sorted, and the reply draft to review. */
export function teamEmail(lead, ares, triage, meta = {}) {
  const cat = CATEGORY_LABEL[triage.category] ?? triage.category;
  const pri = PRIORITY_LABEL[triage.priority] ?? triage.priority;
  const subject = `[${pri}] ${cat}: ${lead.name || lead.email || "web bez kontaktu"}${ares.firm ? ` (${ares.firm})` : ""}`;
  const badEmail = (meta.flags || []).includes("email_invalid");
  const rows = [
    ["Přijato", lead.receivedAt],
    ["Jméno", lead.name || "neuvedeno"],
    ["E-mail", badEmail
      ? (lead.email ? `${lead.email} (neplatná adresa, potvrzení neodešlo)` : "neplatná adresa, příliš dlouhá na uložení; potvrzení neodešlo")
      : lead.email],
    ["IČO", lead.ico || "neuvedeno"],
    ["ARES", ARES_LABEL[ares.status] ?? ares.status],
    ["Firma", ares.firm],
    ["Sídlo", ares.seat],
    ["Zánik", ares.closed],
    ["Kategorie", cat],
    ["Priorita", pri],
    ["Jazyk", triage.language],
    ["Shrnutí", triage.summary],
    ["Třídění", meta.source === "ai" ? `AI (${meta.model || "Claude"})` : "pravidla (bez AI)"],
    ["Upozornění", (meta.flags || []).map(flagLabel).join(", ")],
  ].filter(([, v]) => v);
  const table = rows.map(([k, v]) => `<tr><th align="left">${escapeHtml(k)}</th><td>${br(v)}</td></tr>`).join("");
  const draft = triage.reply_draft
    ? `<h3>Návrh odpovědi (zkontrolujte před odesláním)</h3><blockquote>${br(triage.reply_draft)}</blockquote>`
    : "<p>Bez návrhu odpovědi.</p>";
  const html = `<table cellpadding="4">${table}</table><h3>Zpráva</h3><blockquote>${br(lead.message || "(bez textu)")}</blockquote>${draft}`;
  const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n") +
    `\n\nZpráva:\n${lead.message || "(bez textu)"}\n\nNávrh odpovědi (zkontrolujte):\n${triage.reply_draft || "(žádný)"}`;
  return { subject, html, text };
}

/** Alert to the team when a workflow run fails (from the Error Trigger's data). */
export function errorEmail(data) {
  const wf = data?.workflow?.name || "workflow";
  const ex = data?.execution || {};
  const node = ex.lastNodeExecuted || ex.error?.node?.name || "";
  const message = String(ex.error?.message || data?.trigger?.error?.message || "neznámá chyba").slice(0, 500);
  const subject = `Chyba v automatizaci: ${wf}${node ? `, uzel ${node}` : ""}`;
  const rows = [
    ["Workflow", wf],
    ["Uzel", node],
    ["Chyba", message],
    ["Spuštění", ex.url || ex.id || ""],
    ["Režim", ex.mode || ""],
  ].filter(([, v]) => v);
  // The failed node says what is missing: the stored lead, the team e-mail, the customer confirmation or the report.
  const advice = "Spuštění se nedokončilo. Podle uzlu zjistěte, co chybí (uložení poptávky, e-mail týmu, potvrzení zákazníkovi nebo ranní přehled), a doplňte to ručně.";
  const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n") + `\n\n${advice}`;
  const html = `<table cellpadding="4">${rows.map(([k, v]) => `<tr><th align="left">${escapeHtml(k)}</th><td>${br(v)}</td></tr>`).join("")}</table>` +
    `<p>${advice}</p>`;
  return { subject, text, html };
}

// One lead row. The Google Sheet uses the Czech headers; the n8n Data Table (local mode) uses the plain keys,
// because its column names allow only letters, digits and underscores.
export const ROW_COLUMNS = [
  ["prijato", "Přijato"], ["jmeno", "Jméno"], ["email", "E-mail"], ["ico", "IČO"], ["firma", "Firma"],
  ["sidlo", "Sídlo"], ["ares", "ARES"], ["kategorie", "Kategorie"], ["priorita", "Priorita"], ["shrnuti", "Shrnutí"],
  ["trideni", "Třídění"], ["stav", "Stav"],
];

/** The row with the plain keys (Data Table). */
export function tableRow(lead, ares, triage, source) {
  return {
    prijato: lead.receivedAt,
    jmeno: lead.name,
    email: lead.email,
    ico: lead.ico,
    firma: ares.firm,
    sidlo: ares.seat,
    ares: ARES_LABEL[ares.status] ?? ares.status,
    kategorie: CATEGORY_LABEL[triage.category] ?? triage.category,
    priorita: PRIORITY_LABEL[triage.priority] ?? triage.priority,
    shrnuti: triage.summary,
    trideni: source === "ai" ? "AI" : "pravidla",
    stav: triage.category === "spam" ? "spam" : "nová",
  };
}

/** The same row with the sheet's Czech headers. */
export function sheetRow(lead, ares, triage, source) {
  const row = tableRow(lead, ares, triage, source);
  return Object.fromEntries(ROW_COLUMNS.map(([key, header]) => [header, row[key]]));
}

/** Any stored row (sheet or table) back to the plain keys. */
export function plainRow(row) {
  return Object.fromEntries(ROW_COLUMNS.map(([key, header]) => [key, row?.[key] ?? row?.[header] ?? ""]));
}
