import { ROW_COLUMNS } from "./emails.js";
import { KEEP_HOURS, RECEIPT_CATEGORIES, RECEIPT_PRIORITIES, createdAtToT, isReasonCode } from "./receipts.js";

// The copy of each stored lead in Google Sheets, on top of the n8n Data Tables (which stay the main store), and the
// hourly clean-up of those copies. Two files, each with its own setting (empty: the branch never runs):
// - private (config.sheetsPrivateId): the team's mini-CRM, the stored lead row plus the receipt number; in the public
//   demo without the contact columns, without the summary (it can hold the visitor's own words, and a file's version
//   history keeps deleted rows for good) and without a sole trader's IČO;
// - public (config.sheetsPublicId, anyone with the link can view): only values the decision receipt already
//   publishes on /overeni, with the time cut to the hour.
// Runs in Node, in n8n's task runner (UTC on the server, Prague time locally) and in its vm sandbox: types are checked
// with typeof, Array.isArray and Number.isSafeInteger only, and every Prague time goes through Intl with an explicit
// time zone, never a local-time Date method.

export const SHEETS = ["private", "public"];
export const SHEET_CONFIG_KEYS = { private: "sheetsPrivateId", public: "sheetsPublicId" };
export const SHEET_LABELS = { private: ["soukromý list", "private sheet"], public: ["veřejný list", "public sheet"] };
// The private sheet's receipt column; the other headers are the Czech ones of the lead row (emails.js ROW_COLUMNS),
// the same as the team summary and the output: google sheet.
export const PRIVATE_RECEIPT_COLUMN = "Účtenka";
export const PUBLIC_SHEET_COLUMNS = [
  "Hodina (Praha) / Hour (Prague)",
  "Kategorie / Category",
  "Priorita / Priority",
  "Třídění / Sorted by",
  "Důvod pravidel / Rules reason",
  "Účtenka / Receipt",
  "Ověření / Check",
];
// The clean-up reads each sheet's time from this column. The public one holds whole hours, so a row counts as old
// only once its whole hour is past the 168 hours.
export const SHEET_TIME = {
  private: { column: "Přijato", unitMs: 0 },
  public: { column: PUBLIC_SHEET_COLUMNS[0], unitMs: 3600000 },
};
// At most this many deletions (one Sheets request each) per clean-up run, well under Google's per-minute write quota;
// the rest go an hour later.
export const SHEET_MAX_RANGES = 40;

const SHEET_CATEGORY = { poptavka: "poptávka (inquiry)", reklamace: "reklamace (complaint)", dotaz: "dotaz (question)", spam: "spam" };
const SHEET_PRIORITY = { vysoka: "vysoká (high)", stredni: "střední (medium)", nizka: "nízká (low)" };
const SHEET_HOUR_MS = 3600000;
const SHEET_DAY_MS = 86400000;
const SHEET_SITE = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;

/** Whether the sheet's setting holds anything: the same test as the gate IF nodes in the workflows. */
export function sheetsOn(config, sheet) {
  const key = SHEET_CONFIG_KEYS[sheet];
  const value = config !== null && typeof config === "object" && key ? config[key] : "";
  return String(value ?? "").trim() !== "";
}

// ---- Prague time ------------------------------------------------------------------------------------------------

let pragueFormat = null;

/** The wall clock in Prague at an instant: { y, mo, d, h, mi, s }. */
export function pragueWall(ms) {
  pragueFormat ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Prague", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const w = { y: 0, mo: 0, d: 0, h: 0, mi: 0, s: 0 };
  const names = { year: "y", month: "mo", day: "d", hour: "h", minute: "mi", second: "s" };
  for (const p of pragueFormat.formatToParts(new Date(ms))) {
    if (names[p.type]) w[names[p.type]] = Number(p.value);
  }
  return w;
}

const wallUtc = (w) => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
const pragueOffset = (ms) => wallUtc(pragueWall(ms)) - Math.floor(ms / 1000) * 1000;

/**
 * The instant of a Prague wall-clock time. In the autumn hour that happens twice, and for a time skipped in spring,
 * it takes the later instant, so a row is never treated as older than it can be.
 */
export function fromPragueWall(y, mo, d, h = 0, mi = 0, s = 0, ms = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const wanted = Date.UTC(y, mo - 1, d, h, mi, s);
  let valid = null;
  let any = null;
  for (const off of [pragueOffset(guess - SHEET_DAY_MS), pragueOffset(guess), pragueOffset(guess + SHEET_DAY_MS)]) {
    const t = guess - off;
    any = any === null ? t : Math.max(any, t);
    if (wallUtc(pragueWall(t)) === wanted) valid = valid === null ? t : Math.max(valid, t);
  }
  return valid ?? any;
}

const pad2 = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DD HH:00", the Prague hour an instant falls in (Prague's offsets are whole hours). */
export function pragueHour(ms) {
  const w = pragueWall(ms);
  return `${w.y}-${pad2(w.mo)}-${pad2(w.d)} ${pad2(w.h)}:00`;
}

// ---- the rows ---------------------------------------------------------------------------------------------------

/**
 * The private sheet's row: the stored lead row (finishLead's `row`, the Data Table's plain keys) under the Czech
 * headers, plus the receipt number. The public demo's form asks for no name or e-mail, so with `contact: false` those
 * two always-empty columns are left out. With `text: false` the summary (Shrnutí) is left out too: on the rules path
 * it is the message's first sentence, and Google's version history would keep it after the 7 days. With `ico: false`
 * the IČO cell stays empty (a sole trader's IČO names a person).
 */
export function privateSheetRow(row, receipt, { contact = true, text = true, ico = true } = {}) {
  const r = row !== null && typeof row === "object" ? row : {};
  const out = {};
  for (const [key, header] of ROW_COLUMNS) {
    if (!contact && (key === "jmeno" || key === "email")) continue;
    if (!text && key === "shrnuti") continue;
    const v = key === "ico" && !ico ? "" : r[key];
    out[header] = v === null || v === undefined ? "" : v;
  }
  const id = receipt !== null && typeof receipt === "object" ? receipt.id : undefined;
  out[PRIVATE_RECEIPT_COLUMN] = Number.isSafeInteger(id) && id >= 1 ? id : "";
  return out;
}

/** The site's origin for the public sheet's links, or "" when the setting is not an https origin. */
export function siteOrigin(value) {
  const s = String(value ?? "").trim().replace(/\/+$/, "");
  return SHEET_SITE.test(s) ? s : "";
}

/**
 * The public sheet's row, built from the stored receipt row alone ("Zapiš účtenku": the uctenky columns plus id and
 * createdAt), so it can hold nothing the receipt does not already publish on /overeni: the hour of its time t (in
 * Prague), category, priority, Claude or the rules (and the rules' reason code), the receipt number, and the link to
 * its check. `linked` is the public demo, whose receipts the server seals and publishes; `siteUrl` its address.
 */
export function publicSheetRow(receipt, { linked = false, siteUrl = "" } = {}) {
  const r = receipt !== null && typeof receipt === "object" ? receipt : {};
  const t = createdAtToT(r.createdAt);
  const n = Number.isSafeInteger(r.id) && r.id >= 1 ? r.id : "";
  const rules = r.path === "rules";
  const path = r.path === "claude" ? "Claude" : rules ? "pravidla (rules)" : "";
  const fragment = t && n !== "" ? `/overeni#u-${t.slice(0, 10)}-${n}` : "";
  const values = [
    t ? pragueHour(Date.parse(t)) : "",
    RECEIPT_CATEGORIES.includes(r.category) ? SHEET_CATEGORY[r.category] : "",
    RECEIPT_PRIORITIES.includes(r.priority) ? SHEET_PRIORITY[r.priority] : "",
    path,
    rules && isReasonCode(r.reason) ? r.reason : "",
    n,
    linked && fragment ? `${siteOrigin(siteUrl)}${fragment}` : "",
  ];
  return Object.fromEntries(PUBLIC_SHEET_COLUMNS.map((header, i) => [header, values[i]]));
}

/** The row a sheet gets for one stored lead: `done` is the result of "Dokonči", `receipt` the stored receipt row. */
export function sheetRowFor(sheet, done, receipt) {
  const d = done !== null && typeof done === "object" ? done : {};
  const c = d.config !== null && typeof d.config === "object" ? d.config : {};
  if (sheet === "private") {
    // The public demo: no contact columns, no summary, and the IČO only when ARES found it as a firm. A sole trader's
    // IČO names a person (pipeline.js hidePersons), and the field is free text: a typo, a name or a person's DIČ
    // (cleanIco leaves those as typed) would otherwise outlive the 7 days in the file's version history. So an IČO
    // that fails the checksum, is not in ARES, or could not be looked up stays out too.
    const demo = c.publicDemo === true;
    const ares = d.ares !== null && typeof d.ares === "object" ? d.ares : {};
    const person = ares.person === true
      || (d.row !== null && typeof d.row === "object" && d.row.firma === "podnikající fyzická osoba");
    const firm = (ares.status === "found" || ares.status === "closed") && !person;
    return privateSheetRow(d.row, receipt, { contact: !demo, text: !demo, ico: !demo || firm });
  }
  if (sheet === "public") return publicSheetRow(receipt, { linked: c.publicDemo === true, siteUrl: c.siteUrl });
  throw new Error(`sheetRowFor: unknown sheet ${sheet}`);
}

// ---- a failed copy ----------------------------------------------------------------------------------------------

/**
 * An error (n8n's error item, a string, or nothing) as one short line of plain text. For an HTTP error n8n's
 * NodeApiError puts generic text in `message` ("Forbidden - perhaps check your credentials?") and Google's own reason
 * in `description`, so both are kept, a repeat dropped.
 */
export function sheetsErrorText(error) {
  const field = (e, key) => (e !== null && typeof e === "object" && typeof e[key] === "string" ? e[key].trim() : "");
  const message = field(error, "message");
  const description = field(error, "description");
  const both = message && description && !message.includes(description) && !description.includes(message)
    ? `${message} (${description})`
    : description.includes(message) ? description : message;
  const raw = typeof error === "string" ? error : both || field(error && error.cause, "message");
  // Control characters (newlines included) become spaces, so the line cannot be made to look like more rows.
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
}

/**
 * The alert a failed copy leaves in the outbox table (odchozi_posta), in the shape the error workflow uses there.
 * It names the sheet, the receipt and Google's error text, never a value of the lead. `publicDemo`: the build shows
 * the visitor a result page (only there does the alert say the visitor saw it). The missing row can be rebuilt from
 * poptavky (private sheet) or from the receipt in uctenky (public sheet, publicSheetRow).
 */
export function sheetsAlert(sheet, { receipt, error, teamEmail = "", nowMs = Date.now(), publicDemo = false } = {}) {
  const [cs, en] = SHEET_LABELS[sheet] ?? ["list", "sheet"];
  const r = receipt !== null && typeof receipt === "object" ? receipt : {};
  const n = Number.isSafeInteger(r.id) && r.id >= 1 ? r.id : null;
  const t = createdAtToT(r.createdAt);
  const message = sheetsErrorText(error);
  const table = sheet === "public" ? "uctenky" : "poptavky";
  const predmet = `Kopie do Google Sheets se nezapsala: ${cs}${n ? `, účtenka č. ${n}` : ""}`;
  const text = [
    `List: ${cs} (${en})`,
    `Účtenka: ${n ? `č. ${n}` : "bez čísla"}${t ? `, ${t} (UTC)` : ""}`,
    `Chyba: ${message || "n8n k chybě nedal text; spusťte uzel ručně v editoru"}`,
    "",
    `Poptávka, její účtenka i případné e-maily jsou uložené v n8n (Data Tables)${publicDemo ? ", návštěvník viděl výsledek jako obvykle" : ""}. Chybí jen řádek v listu: doplňte ho ručně z tabulky ${table}, nebo ho vynechte. Zkontrolujte přihlašovací údaje Google Sheets (demo), sdílení souboru s účtem služby a ID v nastavení.`,
    `The Google Sheets copy failed; the lead, its receipt and any e-mails are stored in n8n${publicDemo ? " and the visitor saw the usual result" : ""}. Only the sheet's row is missing (add it by hand from the ${table} table, or leave it out).`,
  ].join("\n");
  return { prijato: new Date(nowMs).toISOString(), druh: "chyba", komu: String(teamEmail ?? ""), predmet, text };
}

// ---- the clean-up -----------------------------------------------------------------------------------------------

const ISO_ZONED = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;
const ISO_LOCAL = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?$/;
const CZECH_DATE = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
// Google's serial dates (days since 30 December 1899): 1 January 2000 to 1 January 2100, so a stray number is not
// read as a time.
const SERIAL_MIN = 36526;
const SERIAL_MAX = 73051;
const SERIAL_EPOCH = 25569; // 1 January 1970

function validParts(y, mo, d, h = 0, mi = 0, s = 0) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const back = new Date(Date.UTC(y, mo - 1, d));
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d;
}

/** A Prague calendar day as { start, end }: midnight to the next midnight (23 or 25 hours on DST days). */
function pragueDay(y, mo, d) {
  const next = new Date(Date.UTC(y, mo - 1, d) + SHEET_DAY_MS);
  return { start: fromPragueWall(y, mo, d), end: fromPragueWall(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()) };
}

/** A Prague wall time with the precision it was written in: seconds, minutes, or a whole day without a time. */
function pragueSpan(y, mo, d, h, mi, s, frac) {
  if (h === undefined) return validParts(y, mo, d) ? pragueDay(y, mo, d) : null;
  if (!validParts(y, mo, d, h, mi, s ?? 0)) return null;
  const ms = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
  const start = fromPragueWall(y, mo, d, h, mi, s ?? 0, ms);
  return { start, end: start + (frac ? 1 : s !== undefined ? 1000 : 60000) };
}

const part = (v) => (v === undefined ? undefined : Number(v));

/**
 * A sheet cell's time as { start, end } in ms (end exclusive: the latest instant the value can mean, plus one), or
 * null when it cannot be read. Accepted: an ISO time with Z or an offset (what the automation writes), an ISO date or
 * date-time without a zone and the Czech "4. 11. 2026 14:30" (Prague time), and the serial number Google Sheets
 * returns for a date typed into the sheet (Prague time; the file's time zone should be Prague). "11/4/2026" and
 * anything else are not guessed at.
 */
export function sheetTimeSpan(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < SERIAL_MIN || value > SERIAL_MAX) return null;
    const wall = new Date(Math.round((value - SERIAL_EPOCH) * 86400) * 1000);
    const [y, mo, d] = [wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate()];
    if (Number.isInteger(value)) return pragueDay(y, mo, d);
    return pragueSpan(y, mo, d, wall.getUTCHours(), wall.getUTCMinutes(), wall.getUTCSeconds());
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  let m = ISO_ZONED.exec(s);
  if (m) {
    const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => part(m[i]));
    if (!validParts(y, mo, d, h, mi, sec ?? 0)) return null;
    let offset = 0;
    if (m[8].toUpperCase() !== "Z") {
      const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(m[8]);
      if (!z || Number(z[2]) > 14 || Number(z[3] ?? 0) > 59) return null;
      offset = (z[1] === "-" ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3] ?? 0)) * 60000;
    }
    const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
    const start = Date.UTC(y, mo - 1, d, h, mi, sec ?? 0, ms) - offset;
    return { start, end: start + (m[7] ? 1 : sec !== undefined ? 1000 : 60000) };
  }
  m = ISO_LOCAL.exec(s);
  if (m) return pragueSpan(part(m[1]), part(m[2]), part(m[3]), part(m[4]), part(m[5]), part(m[6]), m[7]);
  m = CZECH_DATE.exec(s);
  if (m) return pragueSpan(part(m[3]), part(m[2]), part(m[1]), part(m[4]), part(m[5]), part(m[6]), undefined);
  return null;
}

/**
 * What the hourly clean-up deletes from one sheet. `items` are the read node's items (each { json: { row_number,
 * <header>: value } }; an empty sheet gives one {} item). A row goes when the latest time its value can mean is more
 * than `keepHours` hours before `nowMs`. A row whose time cannot be read, or lies more than a day ahead of `nowMs` (a
 * typed 2062, which would otherwise never be old), is never deleted: it is listed in `unreadable` (and the report node
 * fails the run with that list). A sheet without the time column deletes nothing.
 * `ranges` are runs of adjacent old rows, bottom first, so each deletion leaves the row numbers of the next intact;
 * at most `maxRanges` per run (the rest wait an hour). Running the plan again on what is left deletes nothing more.
 */
export function cleanupPlan(items, { sheet, nowMs, keepHours = KEEP_HOURS, maxRanges = SHEET_MAX_RANGES } = {}) {
  const spec = SHEET_TIME[sheet];
  if (!spec) throw new Error(`cleanupPlan: unknown sheet ${sheet}`);
  if (!Number.isFinite(nowMs)) throw new Error("cleanupPlan: nowMs is missing");
  const cutoff = nowMs - keepHours * SHEET_HOUR_MS;
  const rows = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const j = item !== null && typeof item === "object" && item.json !== null && typeof item.json === "object" ? item.json : {};
    const n = j.row_number;
    if (!Number.isSafeInteger(n) || n < 2 || rows.has(n)) continue;
    const filled = Object.keys(j).some((k) => k !== "row_number" && j[k] !== "" && j[k] !== null && j[k] !== undefined);
    if (filled) rows.set(n, j);
  }
  const hasColumn = [...rows.values()].some((j) => Object.keys(j).includes(spec.column));
  const old = [];
  const unreadable = [];
  for (const [n, j] of rows) {
    const span = hasColumn ? sheetTimeSpan(j[spec.column]) : null;
    if (!span || span.start > nowMs + SHEET_DAY_MS) unreadable.push(n);
    else if (Math.max(span.end, span.start + spec.unitMs) <= cutoff) old.push(n);
  }
  old.sort((a, b) => b - a);
  unreadable.sort((a, b) => a - b);
  const runs = [];
  for (const n of old) {
    const last = runs[runs.length - 1];
    if (last && last.start === n + 1) {
      last.start = n;
      last.count += 1;
    } else runs.push({ start: n, count: 1 });
  }
  return {
    sheet,
    column: spec.column,
    hasColumn: hasColumn || rows.size === 0,
    cutoff: new Date(cutoff).toISOString(),
    rows: rows.size,
    old,
    unreadable,
    ranges: runs.slice(0, Math.max(0, maxRanges)),
    deferred: Math.max(0, runs.length - Math.max(0, maxRanges)),
  };
}

/** "1 řádek zůstává", "3 řádky zůstávají", "5 řádků zůstává". */
function czRowsKept(n) {
  if (n === 1) return "1 řádek zůstává";
  if (n >= 2 && n <= 4) return `${n} řádky zůstávají`;
  return `${n} řádků zůstává`;
}

/**
 * What the report node says when a sheet has rows it could not judge ("" when there are none): row numbers only,
 * short enough for the error alert (which keeps 500 characters of the message).
 */
export function cleanupProblem(plan) {
  if (!plan || !Array.isArray(plan.unreadable) || plan.unreadable.length === 0) return "";
  const [cs, en] = SHEET_LABELS[plan.sheet] ?? ["list", "sheet"];
  const n = plan.unreadable.length;
  if (!plan.hasColumn) {
    return `Úklid Google Sheets (${cs}): v záhlaví listu chybí sloupec „${plan.column}“, proto se nic nesmazalo (${czRowsKept(n)}). Vraťte název sloupce. | Sheets clean-up (${en}): no "${plan.column}" header, nothing was deleted.`;
  }
  const shown = plan.unreadable.slice(0, 20).join(", ") + (n > 20 ? ", …" : "");
  const why = n === 1 ? "nemá čitelný čas nebo má čas v budoucnosti" : "nemají čitelný čas nebo mají čas v budoucnosti";
  return `Úklid Google Sheets (${cs}): ${czRowsKept(n)} v listu, protože ve sloupci „${plan.column}“ ${why} (${n === 1 ? "řádek" : "řádky"} ${shown}). Opravte čas (např. 2026-11-04 14:30), nebo ${n === 1 ? "řádek" : "řádky"} smažte ručně. | Sheets clean-up (${en}): ${n} row(s) without a readable or past time were kept.`;
}
