import { CATEGORY_LABEL, PRIORITY_LABEL } from "./emails.js";
import { CHECK_CODES, RECEIPT_CATEGORIES, RECEIPT_PRIORITIES, createdAtToT, isReasonCode } from "./receipts.js";
import { sheetsErrorText } from "./sheets.js";

// The Salesforce record each stored lead gets (README.md, "Záznam v Salesforce"): one Lead in the owner's Salesforce
// org, created by n8n's Salesforce node after the lead, its receipt, the e-mails and the Google Sheets copies. The
// n8n Data Tables stay the main store, so a Salesforce error only leaves an alert row in odchozi_posta.
// The record holds the same kind of values as the public demo's private Google Sheets row and never more: no name, no
// e-mail, no message text and no summary (on the rules path it is the message's first sentence). The IČO and the
// firm's seat (in the Description and in the Lead's address fields) go in only when ARES found the IČO for a firm (a
// sole trader's IČO, name and seat name a person). Local build only: the public build has no Salesforce node (npm run
// validate checks it).
// Runs in n8n's task runner and its vm sandbox, like sheets.js: types are checked with typeof, Array.isArray and
// Number.isSafeInteger only.

export const SALESFORCE_CONFIG_KEY = "salesforceEnabled";
// Standard values of a new org's Lead picklists. Spam is still recorded (every sorted message gets a record) but
// closed at once, so it never sits in the open queue.
export const SALESFORCE_STATUS = { open: "Open - Not Contacted", spam: "Closed - Not Converted" };
export const SALESFORCE_RATING = { vysoka: "Hot", stredni: "Warm", nizka: "Cold" };
export const SALESFORCE_SOURCE = "Web";
// Company is required on a Lead: a lead without an IČO, or with one ARES did not confirm, gets this.
export const SALESFORCE_NO_COMPANY = "Neuvedeno (web)";
export const SALESFORCE_PERSON_COMPANY = "podnikající fyzická osoba";
// Country stays empty: with State and Country/Territory Picklists on (new orgs) it must match the org's own list.
export const SALESFORCE_FIELDS = ["LastName", "Company", "LeadSource", "Status", "Rating", "Street", "City", "PostalCode", "Description"];
// Salesforce's field limits: Lead.LastName 80, Company 255, Street 255, City 40, PostalCode 20, Description 32,000.
const LIMITS = { LastName: 80, Company: 255, Street: 255, City: 40, PostalCode: 20, Description: 32000 };
const SF_ICO = /^\d{8}$/;
const SF_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,79}$/;
// The last part of ARES's text address: the PSČ (5 digits, sometimes written "170 00") and the town.
const SF_TOWN = /^(\d{3}) ?(\d{2}) (\S.*)$/;

/** Whether the setting switches the Salesforce record on: the same test as the gate IF node in the workflow. */
export function salesforceOn(config) {
  return config !== null && typeof config === "object" && config[SALESFORCE_CONFIG_KEY] === true;
}

/** One line of plain text, at most `max` characters: control characters (newlines included) become spaces. */
function sfLine(value, max) {
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * ARES's text address of a seat ("Jankovcova 1522/53, Holešovice, 17000 Praha 7": street and number, district, then
 * the PSČ and the town) as the Lead's Street, City and PostalCode. An address of any other shape leaves all three
 * empty; the Description still has it whole.
 */
function sfAddress(seat) {
  const parts = seat.split(",").map((p) => p.trim()).filter(Boolean);
  const town = SF_TOWN.exec(parts[parts.length - 1] ?? "");
  if (!town) return { Street: "", City: "", PostalCode: "" };
  return {
    Street: sfLine(parts.slice(0, -1).join(", "), LIMITS.Street),
    City: sfLine(town[3], LIMITS.City),
    PostalCode: `${town[1]} ${town[2]}`,
  };
}

/**
 * The Lead for one stored lead: `done` is the result of "Dokonči" (finishLead), `receipt` the stored receipt row
 * ("Zapiš účtenku": the uctenky columns plus id and createdAt). Category, priority, Claude or the rules and the checks
 * come from the receipt, whose values are all from fixed lists; the firm, its seat and the IČO from ARES, only for a
 * firm ARES found. LastName (required, and what lists show) is "Poptávka č. <receipt> (<UTC date>)": unique, because
 * a receipt is named by its UTC date and number, so the org's duplicate rules have nothing to match.
 */
export function salesforceLead(done, receipt) {
  const d = done !== null && typeof done === "object" ? done : {};
  const r = receipt !== null && typeof receipt === "object" ? receipt : {};
  const ares = d.ares !== null && typeof d.ares === "object" ? d.ares : {};
  const row = d.row !== null && typeof d.row === "object" ? d.row : {};
  const lead = d.lead !== null && typeof d.lead === "object" ? d.lead : {};
  const n = Number.isSafeInteger(r.id) && r.id >= 1 ? r.id : null;
  const t = createdAtToT(r.createdAt);
  const category = RECEIPT_CATEGORIES.includes(r.category) ? r.category : "";
  const priority = RECEIPT_PRIORITIES.includes(r.priority) ? r.priority : "";
  const person = ares.person === true || row.firma === SALESFORCE_PERSON_COMPANY;
  const firm = (ares.status === "found" || ares.status === "closed") && !person;
  const firmName = firm ? sfLine(ares.firm, LIMITS.Company) : "";
  const ico = firm && SF_ICO.test(String(lead.ico ?? "")) ? String(lead.ico) : "";
  const seat = firm ? sfLine(ares.seat, 300) : "";
  const rules = r.path === "rules";
  const sortedBy = r.path === "claude" ? "Claude" : rules ? `pravidla${isReasonCode(r.reason) ? ` (${r.reason})` : ""}` : "";
  const checks = String(r.checks ?? "").split(",").filter((c) => CHECK_CODES.includes(c));
  const aresLabel = person ? "podnikající fyzická osoba" : ares.status === "found" ? "firma nalezena"
    : ares.status === "closed" ? "firma zanikla" : ares.status === "not_found" ? "IČO v ARES není"
      : ares.status === "error" ? "ARES neodpověděl" : ares.status === "invalid" ? "neplatné IČO" : "bez IČO";
  const description = [
    `Kategorie: ${category ? CATEGORY_LABEL[category] : "neznámá"}`,
    `Priorita: ${priority ? PRIORITY_LABEL[priority] : "neznámá"}`,
    `Třídění: ${sortedBy || "neznámé"}`,
    `ARES: ${aresLabel}`,
    ico && `IČO: ${ico}`,
    seat && `Sídlo: ${seat}`,
    checks.length > 0 && `Kontroly: ${checks.join(", ")}`,
    `Účtenka: ${n ? `č. ${n}` : "bez čísla"}${t ? `, ${t} (UTC)` : ""}`,
    "Jméno, e-mail a text zprávy se do Salesforce nepřenášejí; jsou jen v n8n (tabulka poptavky).",
  ].filter(Boolean).join("\n");
  return {
    LastName: sfLine(`Poptávka ${n ? `č. ${n}` : "bez čísla"}${t ? ` (${t.slice(0, 10)})` : ""}`, LIMITS.LastName),
    Company: firmName || (person ? SALESFORCE_PERSON_COMPANY : SALESFORCE_NO_COMPANY),
    LeadSource: SALESFORCE_SOURCE,
    Status: category === "spam" ? SALESFORCE_STATUS.spam : SALESFORCE_STATUS.open,
    Rating: priority ? SALESFORCE_RATING[priority] : "",
    ...sfAddress(seat),
    Description: description.slice(0, LIMITS.Description),
  };
}

/**
 * The error of a failed create as one short line: n8n's message and Salesforce's own text (sheetsErrorText), plus
 * Salesforce's error code and the HTTP status when the node reported them. `json` is the error item's json: only its
 * errorCode and httpCode are read (n8n merges the Lead the node tried to write into it), never another value.
 */
export function salesforceErrorText(error, json) {
  const j = json !== null && typeof json === "object" ? json : {};
  const code = typeof j.errorCode === "string" && SF_ERROR_CODE.test(j.errorCode) ? j.errorCode : "";
  const http = /^[1-5]\d\d$/.test(String(j.httpCode ?? "")) ? String(j.httpCode) : "";
  const text = sheetsErrorText(error) || (typeof j.error === "string" ? sheetsErrorText(j.error) : "");
  const tags = [code, http && `HTTP ${http}`].filter((x) => x && !text.includes(x));
  return [text, tags.length ? `[${tags.join(", ")}]` : ""].filter(Boolean).join(" ");
}

/**
 * The alert a failed Salesforce record leaves in the outbox table (odchozi_posta), in the shape the error workflow
 * uses there: the receipt and Salesforce's error, never a value of the lead. The missing Lead can be added by hand from
 * poptavky, or left out.
 */
export function salesforceAlert({ receipt, error, json, teamEmail = "", nowMs = Date.now() } = {}) {
  const r = receipt !== null && typeof receipt === "object" ? receipt : {};
  const n = Number.isSafeInteger(r.id) && r.id >= 1 ? r.id : null;
  const t = createdAtToT(r.createdAt);
  const message = salesforceErrorText(error, json);
  const predmet = `Záznam v Salesforce se nevytvořil${n ? `: účtenka č. ${n}` : ""}`;
  const text = [
    "Objekt: Lead",
    `Účtenka: ${n ? `č. ${n}` : "bez čísla"}${t ? `, ${t} (UTC)` : ""}`,
    `Chyba: ${message || "n8n k chybě nedal text; spusťte uzel ručně v editoru"}`,
    "",
    "Poptávka, její účtenka i případné e-maily a kopie do Google Sheets jsou uložené jako obvykle. Chybí jen lead v Salesforce: doplňte ho ručně z tabulky poptavky, nebo ho vynechte. Zkontrolujte přihlášení Salesforce (demo) (v editoru Credentials > Salesforce (demo) > Connect my account) a aplikaci v Salesforce (External Client App).",
    "The Salesforce record failed; the lead, its receipt and any e-mails are stored in n8n as usual. Only the Lead is missing (add it by hand from the poptavky table, or leave it out).",
  ].join("\n");
  return { prijato: new Date(nowMs).toISOString(), druh: "chyba", komu: String(teamEmail ?? ""), predmet, text };
}
