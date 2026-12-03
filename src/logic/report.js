import { escapeHtml, plainRow } from "./emails.js";

// The morning overview: the leads stored since the previous report, counted by category and priority.

const ORDER_CAT = ["poptávka", "reklamace", "dotaz", "spam"];
const ORDER_PRI = ["vysoká", "střední", "nízká"];

const PRAGUE = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Prague", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** The wall-clock time in Prague at an instant (ms). */
function pragueParts(ms) {
  const parts = PRAGUE.formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Prague's offset from UTC at an instant, in ms. */
function pragueOffset(ms) {
  const p = pragueParts(ms);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The same Prague wall-clock time one calendar day earlier: the previous 07:30 report. That is 24 hours back,
 * except across a daylight-saving change (23 or 25), so no lead is skipped or counted twice.
 */
export function dayBefore(ms) {
  const p = pragueParts(ms);
  const wall = Date.UTC(p.y, p.mo - 1, p.d - 1, p.h, p.mi, p.s) + (ms % 1000);
  return wall - pragueOffset(wall - pragueOffset(wall));
}

/** When n8n stored a receipt row (its createdAt, a string or a Date), in ms; NaN when it cannot be read. */
function receiptStoredMs(row) {
  let value = row !== null && typeof row === "object" ? row.createdAt : undefined;
  if (value !== null && typeof value === "object" && typeof value.toISOString === "function") {
    try {
      value = value.toISOString();
    } catch {
      return NaN;
    }
  }
  return typeof value === "string" ? Date.parse(value) : NaN;
}

/**
 * Rows as read from the sheet or the Data Table. `now` is an ISO time (an unreadable one counts as the current
 * time); rows before the previous report are left out. `receipts` are the rows of uctenky: those of the same window
 * whose reason is filter_down (the personal-data filter failed and the rules sorted the lead) are counted, so an
 * outage shows in the report even when nobody read the alerts.
 */
export function morningReport(rows, now, receipts = []) {
  const parsed = Date.parse(now);
  const end = Number.isFinite(parsed) ? parsed : Date.now();
  const start = dayBefore(end);
  const within = (t) => Number.isFinite(t) && t > start && t <= end;
  const recent = (rows || []).map(plainRow).filter((r) => within(Date.parse(r.prijato)));
  const filterDown = (Array.isArray(receipts) ? receipts : [])
    .filter((r) => r !== null && typeof r === "object" && r.reason === "filter_down" && within(receiptStoredMs(r))).length;
  // Rows typed into the sheet by hand may leave the category or priority empty.
  const count = (key, order) => {
    const c = Object.fromEntries(order.map((k) => [k, 0]));
    for (const r of recent) {
      const k = r[key] || "neuvedeno";
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  };
  const byCategory = count("kategorie", ORDER_CAT);
  const byPriority = count("priorita", ORDER_PRI);
  const urgent = recent.filter((r) => r.priorita === "vysoká" && r.kategorie !== "spam");
  const day = new Date(end).toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" });
  const leads = (n) => `${n} ${n === 1 ? "poptávky" : "poptávek"}`;
  const subject = (recent.length
    ? `Ranní přehled ${day}: ${recent.length} ${plural(recent.length)}, ${urgent.length} s vysokou prioritou`
    : `Ranní přehled ${day}: žádné nové poptávky`) + (filterDown ? `, filtr osobních údajů selhal u ${leads(filterDown)}` : "");
  const line = (c) => Object.entries(c).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "žádné";
  // A stored lead can have neither a name nor an address (an address too long to keep is dropped): same fallback as
  // the team e-mail's subject.
  const list = urgent.map((r) => `${r.jmeno || r.email || "bez kontaktu"}${r.firma ? ` (${r.firma})` : ""}: ${r.shrnuti}`);
  const down = filterDown
    ? `\n\nFiltr osobních údajů selhal u ${leads(filterDown)}: roztřídila je pravidla a k Claude se z nich nic neodeslalo. Zkontrolujte, že služba filtru běží.`
    : "";
  const text = (recent.length
    ? `Od včerejšího přehledu: ${recent.length} ${plural(recent.length)}.\nPodle kategorie: ${line(byCategory)}.\nPodle priority: ${line(byPriority)}.` +
      (list.length ? `\n\nVysoká priorita:\n- ${list.join("\n- ")}` : "")
    : "Od včerejšího přehledu nepřišla žádná nová poptávka.") + down;
  const html = `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
  return { subject, text, html, total: recent.length, byCategory, byPriority, urgent: urgent.length, filterDown };
}

function plural(n) {
  if (n === 1) return "nová zpráva";
  if (n >= 2 && n <= 4) return "nové zprávy";
  return "nových zpráv";
}
