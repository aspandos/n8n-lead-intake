// Decision receipts: the shared format (DESIGN-RECEIPTS.md section 4). The n8n seal (src/logic/seal.js), the unit
// tests and the browser verifier on /overeni use these rules, and server/overeni/demo-seal.py mirrors them in Python;
// test/fixtures/receipts/vectors.json pins the bytes.
//
// Self-contained on purpose: no imports and no hash function of its own (pass one in, e.g. sha256Hex from
// ./sha256.js, which is also self-contained). Both files are plain ES modules that a browser can load unchanged, so
// server/www can copy them byte for byte. Code nodes get them pasted in by scripts/inline.js.
//
// Rules for everything here, because it runs in Node, in n8n's task runner sandbox and in browsers, in Prague time
// and in UTC: type checks only through typeof, Array.isArray, Number.isSafeInteger and Object.keys (the sandbox
// breaks instanceof and prototype checks); times only through Date.parse, Date.UTC, getUTC* and toISOString.
//
// Details a mirror must copy exactly:
// - createdAt -> t: "YYYY-MM-DDTHH:MM:SS.mmmZ" (what the Data Table returns), also with a space for the T, fewer
//   millisecond digits or no Z (read as UTC, the stored zone); every part must survive the round trip.
// - Order within a day: t, then n, then C(receipt) as the last tie-break (two receipts can share a number after a
//   backup restore; sharing the millisecond too would still sort the same way everywhere).
// - invalid_ids: the ids of the invalid rows of day D that are safe integers >= 0, ascending; other ids are only
//   counted in `invalid`.

export const RECEIPT_FORMAT = 1;
export const ZERO_ROOT = "0000000000000000000000000000000000000000000000000000000000000000";
export const KEEP_HOURS = 168; // receipts and their rows go after 168 hours, like every stored row of the demo
export const RECEIPT_KEYS = ["ares_found", "category", "checks", "fallback", "model", "n", "path", "priority", "prompt", "reason", "t", "v", "workflow"];
export const RECEIPT_PATHS = ["claude", "rules"];
export const RECEIPT_CATEGORIES = ["poptavka", "reklamace", "dotaz", "spam"];
export const RECEIPT_PRIORITIES = ["vysoka", "stredni", "nizka"];
// Validation flags a receipt may carry, in ascending order.
export const CHECK_CODES = ["ico_invalid", "ico_missing", "message_empty", "message_truncated", "name_missing"];
// Why the rules took over (section 4.3); http_NNN stands for any HTTP status 100 to 599. filter_down came with the
// personal-data filter (DESIGN-SHIELD.md 4.6). Codes are only ever added, never changed, so older receipts stay valid.
export const REASON_CODES = ["ai_off", "daily_cap", "request_failed", "http_NNN", "refusal", "stop_max_tokens", "stop_other", "bad_json", "filter_down", "other"];
// The reasons of a run that sent no Messages API request, so its receipt carries no prompt version.
export const UNSENT_REASONS = ["ai_off", "daily_cap", "filter_down"];
export const REASON_LABELS = {
  ai_off: ["AI je vypnutá", "AI is switched off"],
  daily_cap: ["denní limit volání AI je vyčerpaný", "the daily AI limit is used up"],
  request_failed: ["spojení s AI selhalo", "the connection to the AI failed"],
  http_NNN: ["chyba služby AI (HTTP NNN)", "AI service error (HTTP NNN)"],
  refusal: ["AI odpověď odmítla", "the AI declined to answer"],
  stop_max_tokens: ["odpověď AI byla příliš dlouhá", "the AI's answer was too long"],
  stop_other: ["odpověď AI nebyla dokončená", "the AI's answer was not finished"],
  bad_json: ["odpověď AI neměla správný tvar", "the AI's answer had the wrong shape"],
  filter_down: ["filtr osobních údajů neodpověděl", "the personal-data filter did not answer"],
  other: ["jiná chyba AI", "another AI error"],
};
export const MODEL_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const RECEIPT_HEX64 = /^[0-9a-f]{64}$/;
const RECEIPT_HTTP_REASON = /^http_([1-5][0-9][0-9])$/;
const RECEIPT_T_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RECEIPT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const RECEIPT_CREATED_AT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z?$/;
const DAY_MS = 86400000;

/** A string of printable ASCII (0x20 to 0x7E) without `"` and `\`: the only strings C accepts, keys included. */
function plainAscii(s) {
  if (typeof s !== "string") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

/**
 * Canonical serialisation C(x) (section 4.4): objects with keys sorted by code point and no spaces, arrays in order,
 * plain-ASCII strings (no escape is ever needed), integers 0 to 2^53 - 1, true and false. Throws on anything else:
 * null, undefined, floats, negatives, NaN, other characters, other types.
 */
export function canonical(x) {
  if (x === true) return "true";
  if (x === false) return "false";
  if (typeof x === "number") {
    if (!Number.isSafeInteger(x) || x < 0) throw new Error(`canonical: ${x} is not an integer from 0 to 2^53 - 1`);
    return String(x);
  }
  if (typeof x === "string") {
    if (!plainAscii(x)) throw new Error("canonical: a string holds a character outside printable ASCII, or \" or \\");
    return `"${x}"`;
  }
  if (Array.isArray(x)) {
    const parts = [];
    for (let i = 0; i < x.length; i++) parts.push(canonical(x[i]));
    return `[${parts.join(",")}]`;
  }
  if (x !== null && typeof x === "object") {
    const keys = Object.keys(x).sort();
    const parts = [];
    for (const k of keys) {
      if (!plainAscii(k)) throw new Error("canonical: a key holds a character outside printable ASCII, or \" or \\");
      parts.push(`"${k}":${canonical(x[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`canonical: ${x === null ? "null" : typeof x} is not allowed`);
}

export const isHex64 = (s) => typeof s === "string" && RECEIPT_HEX64.test(s);

/** "YYYY-MM-DD" naming a real calendar day (2026-02-30 is not one, though JavaScript's Date turns it into 2 March). */
export function isUtcDate(d) {
  if (typeof d !== "string" || !RECEIPT_DATE_PATTERN.test(d)) return false;
  const ms = Date.parse(`${d}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === d;
}

/** Midnight UTC of a valid date, in ms. */
export const dayStartMs = (date) => Date.parse(`${date}T00:00:00.000Z`);

/** The date `days` days after (or before, if negative) a valid date. */
export const shiftUtcDate = (date, days) => new Date(dayStartMs(date) + days * DAY_MS).toISOString().slice(0, 10);

/** A reason code from section 4.3 (http_NNN as http_ plus a status from 100 to 599). */
export const isReasonCode = (s) => typeof s === "string" && s !== "http_NNN" && (REASON_CODES.includes(s) || RECEIPT_HTTP_REASON.test(s));

/** [cs, en] label of a reason code; an unknown code reads as "other". */
export function reasonLabel(code) {
  const http = typeof code === "string" ? RECEIPT_HTTP_REASON.exec(code) : null;
  if (http) return REASON_LABELS.http_NNN.map((s) => s.replace("NNN", http[1]));
  return isReasonCode(code) ? REASON_LABELS[code] : REASON_LABELS.other;
}

/**
 * A row's createdAt as the receipt time t ("YYYY-MM-DDTHH:MM:SS.mmmZ", UTC), or "" when it is not a valid time.
 * Accepts the ISO string the Data Table returns, SQLite's "YYYY-MM-DD HH:MM:SS.mmm" (UTC) and a Date.
 */
export function createdAtToT(value) {
  if (value !== null && typeof value === "object" && typeof value.toISOString === "function") {
    try {
      value = value.toISOString();
    } catch {
      return "";
    }
  }
  if (typeof value !== "string") return "";
  const m = RECEIPT_CREATED_AT.exec(value);
  if (!m) return "";
  const ms = (m[7] || "0").padEnd(3, "0");
  const t = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}Z`;
  const parsed = Date.parse(t);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === t ? t : "";
}

/**
 * One `uctenky` row (section 4.1) as a receipt (4.2), keys in canonical order. It only maps; receiptError says
 * whether the result is valid. Null or a missing value in a string column reads as "".
 */
export function rowToReceipt(row) {
  const r = row !== null && typeof row === "object" ? row : {};
  const s = (v) => (v === null || v === undefined ? "" : v);
  const checks = s(r.checks);
  return {
    ares_found: r.ares_found,
    category: s(r.category),
    checks: typeof checks === "string" ? (checks === "" ? [] : checks.split(",")) : null,
    fallback: r.fallback,
    model: s(r.model),
    n: r.id,
    path: s(r.path),
    priority: s(r.priority),
    prompt: s(r.prompt),
    reason: s(r.reason),
    t: createdAtToT(r.createdAt),
    v: r.v,
    workflow: s(r.workflow),
  };
}

/** "" when `r` is a valid receipt (of `date`, when given), else the first broken rule's field name. */
export function receiptError(r, date) {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return "receipt";
  if (Object.keys(r).sort().join(",") !== RECEIPT_KEYS.join(",")) return "keys";
  if (r.v !== RECEIPT_FORMAT) return "v";
  if (!Number.isSafeInteger(r.n) || r.n < 1) return "n";
  if (typeof r.t !== "string" || !RECEIPT_T_PATTERN.test(r.t) || createdAtToT(r.t) !== r.t) return "t";
  if (date !== undefined && r.t.slice(0, 10) !== date) return "t";
  if (!RECEIPT_PATHS.includes(r.path)) return "path";
  const claude = r.path === "claude";
  if (claude ? r.reason !== "" : !isReasonCode(r.reason)) return "reason";
  if (typeof r.model !== "string" || (claude ? !MODEL_PATTERN.test(r.model) : r.model !== "")) return "model";
  if (typeof r.fallback !== "boolean" || (!claude && r.fallback)) return "fallback";
  if (!RECEIPT_CATEGORIES.includes(r.category)) return "category";
  if (!RECEIPT_PRIORITIES.includes(r.priority)) return "priority";
  if (!Array.isArray(r.checks)) return "checks";
  for (let i = 0; i < r.checks.length; i++) {
    if (!CHECK_CODES.includes(r.checks[i]) || (i > 0 && !(r.checks[i - 1] < r.checks[i]))) return "checks";
  }
  if (typeof r.ares_found !== "boolean") return "ares_found";
  // The prompt version is there exactly when a Messages API request was sent in that run.
  const sent = claude || !UNSENT_REASONS.includes(r.reason);
  if (sent ? !isHex64(r.prompt) : r.prompt !== "") return "prompt";
  if (!isHex64(r.workflow)) return "workflow";
  return "";
}

/** Order within a day: t, then n, then the canonical text. */
export function compareReceipts(a, b) {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  if (a.n !== b.n) return a.n - b.n;
  const ca = canonical(a);
  const cb = canonical(b);
  return ca === cb ? 0 : ca < cb ? -1 : 1;
}

/** What entry_hash(i) hashes: "uctenka/1\n" + prev(i) + "\n" + C(receipt). */
export const entryInput = (prev, receipt) => `uctenka/1\n${prev}\n${canonical(receipt)}`;

/** What the root hashes: "den/1\n" + C(header). */
export const rootInput = (header) => `den/1\n${canonical(header)}`;

/** Chains receipts already in order from prevRoot: { entries: [{ receipt, entry_hash }], head }. */
export function chainReceipts(receipts, prevRoot, hash) {
  let prev = prevRoot;
  const entries = [];
  for (const receipt of receipts) {
    prev = hash(entryInput(prev, receipt));
    entries.push({ receipt, entry_hash: prev });
  }
  return { entries, head: prev };
}

/** The day header (section 4.5) for chained entries. */
export function dayHeader({ date, prevRoot, entries, invalid }) {
  const paths = { claude: 0, rules: 0 };
  const prompts = [];
  const workflows = [];
  for (const { receipt } of entries) {
    paths[receipt.path] += 1;
    if (receipt.prompt && !prompts.includes(receipt.prompt)) prompts.push(receipt.prompt);
    if (receipt.workflow && !workflows.includes(receipt.workflow)) workflows.push(receipt.workflow);
  }
  prompts.sort();
  workflows.sort();
  return {
    count: entries.length,
    date,
    head: entries.length ? entries[entries.length - 1].entry_hash : prevRoot,
    invalid,
    paths,
    prev_root: prevRoot,
    v: RECEIPT_FORMAT,
    versions: { prompt: prompts, workflow: workflows },
  };
}

/** The day object: the header with its root, keys in canonical order. */
export const dayObject = (header, root) => ({
  count: header.count,
  date: header.date,
  head: header.head,
  invalid: header.invalid,
  paths: header.paths,
  prev_root: header.prev_root,
  root,
  v: header.v,
  versions: header.versions,
});

/** The header again from a day object (everything but root). */
export function headerOf(day) {
  const header = {};
  for (const k of Object.keys(day)) if (k !== "root") header[k] = day[k];
  return header;
}

/** The exact bytes of day-<date>.json, the ones OpenTimestamps stamps. */
export const dayFileText = (day) => `${canonical(day)}\n`;

/** receipts-<date>.json as first sealed (section 4.6): nothing dropped yet. */
export const receiptsFile = (date, prevRoot, entries) => ({ v: RECEIPT_FORMAT, date, prev_root: prevRoot, start_hash: prevRoot, dropped: 0, receipts: entries });

/**
 * The hourly trim (section 4.6): drops the receipts whose t is more than keepHours old at nowMs (t < now - 168 h,
 * the same test as the Data Table clean-up's createdAt < now - 168 h). Returns the file unchanged, the trimmed
 * file, or null when no receipt is left (the file is then deleted).
 */
export function trimReceiptsFile(file, nowMs, keepHours = KEEP_HOURS) {
  const cutoff = nowMs - keepHours * 3600000;
  let k = 0;
  while (k < file.receipts.length && Date.parse(file.receipts[k].receipt.t) < cutoff) k++;
  if (k === 0) return file;
  if (k === file.receipts.length) return null;
  return { ...file, start_hash: file.receipts[k - 1].entry_hash, dropped: file.dropped + k, receipts: file.receipts.slice(k) };
}

/**
 * Checks a day object against its own root and, when given, its receipts file (section 8, step 2). Recomputes every
 * entry hash from the one before (so a changed receipt fails, and so does every later one). Returns
 * { ok, rootOk, headOk, receipts: [true|false per receipt], problems: [codes] }.
 */
export function checkDay(day, file, hash) {
  const problems = [];
  const rootOk = hash(rootInput(headerOf(day))) === day.root;
  if (!rootOk) problems.push("root");
  const receipts = [];
  let headOk = true;
  if (file) {
    if (file.date !== day.date) problems.push("date");
    if (file.prev_root !== day.prev_root) problems.push("prev_root");
    if (!Number.isSafeInteger(file.dropped) || file.dropped < 0) problems.push("dropped");
    if (file.dropped === 0 && file.start_hash !== day.prev_root) problems.push("start_hash");
    if (file.dropped + file.receipts.length !== day.count) problems.push("count");
    let prev = file.start_hash;
    const paths = { claude: 0, rules: 0 };
    const prompts = [];
    const workflows = [];
    for (let i = 0; i < file.receipts.length; i++) {
      const { receipt, entry_hash } = file.receipts[i];
      const valid = receiptError(receipt, day.date) === "";
      const before = i > 0 ? file.receipts[i - 1].receipt : null;
      // Order is judged only between two valid receipts; an invalid one fails on its own.
      const ordered = !valid || !before || receiptError(before, day.date) !== "" || compareReceipts(before, receipt) < 0;
      let computed = "";
      try {
        computed = hash(entryInput(prev, receipt));
      } catch {
        computed = "";
      }
      receipts.push(valid && ordered && computed === entry_hash);
      prev = computed;
      if (valid) {
        paths[receipt.path] += 1;
        if (receipt.prompt && !prompts.includes(receipt.prompt)) prompts.push(receipt.prompt);
        if (!workflows.includes(receipt.workflow)) workflows.push(receipt.workflow);
      }
    }
    if (receipts.includes(false)) problems.push("receipts");
    headOk = prev === day.head;
    if (!headOk) problems.push("head");
    // Paths and versions are complete only while nothing has been dropped.
    if (file.dropped === 0) {
      if (paths.claude !== day.paths.claude || paths.rules !== day.paths.rules) problems.push("paths");
      if (canonical(prompts.sort()) !== canonical(day.versions.prompt) || canonical(workflows.sort()) !== canonical(day.versions.workflow)) problems.push("versions");
    }
  }
  return { ok: problems.length === 0, rootOk, headOk, receipts, problems };
}
