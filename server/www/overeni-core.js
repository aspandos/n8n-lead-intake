// The checks behind /overeni (DESIGN-RECEIPTS.md, sections 4 and 8), without any DOM: the canonical form C, SHA-256
// through crypto.subtle, the receipt rules, the chain of day roots, the receipts files and the tamper test.
// overeni.js draws the page from these results; server/overeni/tests/verifier.test.mjs runs them in Node.
// The rules mirror src/logic/receipts.js (n8n) and server/overeni/demo-seal.py (the cron job); the tests hold all
// three to the shared vectors in test/fixtures/receipts/vectors.json.
// Type checks use only typeof, Array.isArray, Number.isSafeInteger and Object.keys, as in the other two.

export const ZERO = "0".repeat(64);
export const KEEP_DAYS = 7;
export const RECEIPT_KEYS = ["ares_found", "category", "checks", "fallback", "model", "n", "path", "priority", "prompt", "reason", "t", "v", "workflow"];
export const DAY_KEYS = ["count", "date", "head", "invalid", "paths", "prev_root", "root", "v", "versions"];
export const CATEGORIES = ["poptavka", "reklamace", "dotaz", "spam"];
export const PRIORITIES = ["vysoka", "stredni", "nizka"];
export const CHECKS = ["ico_invalid", "ico_missing", "message_empty", "message_truncated", "name_missing"];
// REASON_CODES of receipts.js without http_NNN (HTTP_REASON covers it), and the reasons with no AI request behind them.
// Exported for the tests, which hold both lists to receipts.js.
export const REASONS = ["ai_off", "daily_cap", "request_failed", "refusal", "stop_max_tokens", "stop_other", "bad_json", "filter_down", "other"];
export const UNSENT = ["ai_off", "daily_cap", "filter_down"];
const HTTP_REASON = /^http_([1-5][0-9][0-9])$/;
const MODEL = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const T = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DAY_MS = 86400000;

export const isHex64 = (s) => typeof s === "string" && HEX64.test(s);
export const isReason = (s) => typeof s === "string" && (REASONS.includes(s) || HTTP_REASON.test(s));
const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const sameKeys = (x, keys) => Object.keys(x).sort().join(",") === keys.join(",");

function plainAscii(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

/** C(x), section 4.4. Throws on null, undefined, floats, negatives, other characters and other types. */
export function canonical(x) {
  if (x === true) return "true";
  if (x === false) return "false";
  if (typeof x === "number") {
    if (!Number.isSafeInteger(x) || x < 0) throw new Error("canonical: not an integer from 0 to 2^53 - 1");
    return String(x);
  }
  if (typeof x === "string") {
    if (!plainAscii(x)) throw new Error("canonical: character outside printable ASCII");
    return `"${x}"`;
  }
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (isObject(x)) {
    const parts = [];
    for (const k of Object.keys(x).sort()) {
      if (!plainAscii(k)) throw new Error("canonical: key outside printable ASCII");
      parts.push(`"${k}":${canonical(x[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error("canonical: value not allowed");
}

export const hasSubtle = () => typeof globalThis.crypto === "object" && globalThis.crypto !== null && typeof globalThis.crypto.subtle === "object" && globalThis.crypto.subtle !== null;

/** Lowercase hex SHA-256 of the UTF-8 bytes of s. */
export async function sha256Hex(s) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  let out = "";
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, "0");
  return out;
}

export const entryHash = (prev, receipt) => sha256Hex(`uctenka/1\n${prev}\n${canonical(receipt)}`);

export function headerOf(day) {
  const header = {};
  for (const k of Object.keys(day)) if (k !== "root") header[k] = day[k];
  return header;
}

export const rootOfHeader = (header) => sha256Hex(`den/1\n${canonical(header)}`);
export const dayFileText = (day) => `${canonical(day)}\n`;

/** "YYYY-MM-DD" naming a real calendar day (JavaScript's Date would turn 2026-02-30 into 2 March). */
export function isDate(d) {
  if (typeof d !== "string" || !DATE.test(d)) return false;
  const ms = Date.parse(`${d}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === d;
}

export const shiftDate = (d, days) => new Date(Date.parse(`${d}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

function isTime(t) {
  if (typeof t !== "string" || !T.test(t)) return false;
  const ms = Date.parse(t);
  return Number.isFinite(ms) && new Date(ms).toISOString() === t;
}

/** "" when r is a valid receipt v1 (section 4.2) of `date` (when given), else the first broken field. */
export function receiptError(r, date) {
  if (!isObject(r)) return "receipt";
  if (!sameKeys(r, RECEIPT_KEYS)) return "keys";
  if (r.v !== 1) return "v";
  if (!Number.isSafeInteger(r.n) || r.n < 1) return "n";
  if (!isTime(r.t) || (date !== undefined && r.t.slice(0, 10) !== date)) return "t";
  if (r.path !== "claude" && r.path !== "rules") return "path";
  const claude = r.path === "claude";
  if (claude ? r.reason !== "" : !isReason(r.reason)) return "reason";
  if (typeof r.model !== "string" || (claude ? !MODEL.test(r.model) : r.model !== "")) return "model";
  if (typeof r.fallback !== "boolean" || (!claude && r.fallback)) return "fallback";
  if (!CATEGORIES.includes(r.category)) return "category";
  if (!PRIORITIES.includes(r.priority)) return "priority";
  if (!Array.isArray(r.checks)) return "checks";
  for (let i = 0; i < r.checks.length; i++) {
    if (!CHECKS.includes(r.checks[i]) || (i > 0 && !(r.checks[i - 1] < r.checks[i]))) return "checks";
  }
  if (typeof r.ares_found !== "boolean") return "ares_found";
  const sent = claude || !UNSENT.includes(r.reason);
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

/** "" when `day` is a day object of the right shape, else the first broken field (the root is checked elsewhere). */
export function dayError(day) {
  if (!isObject(day) || !sameKeys(day, DAY_KEYS)) return "keys";
  if (day.v !== 1) return "v";
  if (!isDate(day.date)) return "date";
  for (const k of ["count", "invalid"]) if (!Number.isSafeInteger(day[k]) || day[k] < 0) return k;
  for (const k of ["prev_root", "head", "root"]) if (!isHex64(day[k])) return k;
  const p = day.paths;
  if (!isObject(p) || !sameKeys(p, ["claude", "rules"]) || !Number.isSafeInteger(p.claude) || !Number.isSafeInteger(p.rules) || p.claude < 0 || p.rules < 0 || p.claude + p.rules !== day.count) return "paths";
  const v = day.versions;
  if (!isObject(v) || !sameKeys(v, ["prompt", "workflow"])) return "versions";
  for (const list of [v.prompt, v.workflow]) {
    if (!Array.isArray(list)) return "versions";
    for (let i = 0; i < list.length; i++) if (!isHex64(list[i]) || (i > 0 && !(list[i - 1] < list[i]))) return "versions";
  }
  if (day.count === 0 && day.head !== day.prev_root) return "head";
  return "";
}

/**
 * The chain of day roots (section 8, step 1), oldest first: per day { date, ok, problems, root } where root is the
 * recomputed one. A day is fine when its shape is right, its root recomputes, its prev_root is the previous day's
 * root (zeros for the first) and it follows the previous day with no gap.
 */
export async function checkChain(days) {
  const out = [];
  let prev = null;
  for (const day of days) {
    const problems = [];
    const shape = dayError(day);
    let root = null;
    if (shape) problems.push(shape);
    else {
      try {
        root = await rootOfHeader(headerOf(day));
      } catch {
        problems.push("canonical");
      }
      if (root !== null && root !== day.root) problems.push("root");
    }
    if (isObject(day)) {
      if (prev === null) {
        if (day.prev_root !== ZERO) problems.push("genesis");
      } else {
        if (day.prev_root !== prev.root) problems.push("prev_root");
        if (!isDate(prev.date) || day.date !== shiftDate(prev.date, 1)) problems.push("gap");
      }
    }
    out.push({ date: isObject(day) ? day.date : "", ok: problems.length === 0, problems, root });
    prev = isObject(day) ? day : null;
  }
  return out;
}

/** The fetched day file is exactly C(day) + "\n", the bytes OpenTimestamps stamped (section 8, step 2). */
export function checkDayText(day, text) {
  try {
    return typeof text === "string" && text === dayFileText(day);
  } catch {
    return false;
  }
}

/**
 * A receipts file against its day object (sections 4.6 and 8, step 2): { ok, problems, receipts, head }, with per
 * receipt { ok, error, computed } where computed is the recomputed entry hash. Every hash is computed from the one
 * computed before it, so one changed receipt fails together with every later one.
 */
export async function checkReceipts(day, file) {
  const problems = [];
  const receipts = [];
  const keys = ["date", "dropped", "prev_root", "receipts", "start_hash", "v"];
  if (!isObject(file) || !Array.isArray(file.receipts) || !keys.every((k) => Object.hasOwn(file, k))) {
    return { ok: false, problems: ["shape"], receipts, head: "" };
  }
  // A file with an extra key fails, but its receipts are still checked one by one, so the page can tell a changed
  // receipt from intact ones in a file of the wrong shape (review, 4 Nov 2026).
  if (!sameKeys(file, keys)) problems.push("shape");
  if (file.v !== 1) problems.push("v");
  if (file.date !== day.date) problems.push("date");
  if (file.prev_root !== day.prev_root) problems.push("prev_root");
  if (!Number.isSafeInteger(file.dropped) || file.dropped < 0) problems.push("dropped");
  if (!isHex64(file.start_hash) || (file.dropped === 0 && file.start_hash !== file.prev_root)) problems.push("start_hash");
  if (file.dropped + file.receipts.length !== day.count) problems.push("count");
  let prev = file.start_hash;
  let before = null;
  const paths = { claude: 0, rules: 0 };
  const prompts = new Set();
  const workflows = new Set();
  for (const item of file.receipts) {
    const receipt = isObject(item) ? item.receipt : undefined;
    let error = isObject(item) && sameKeys(item, ["entry_hash", "receipt"]) ? receiptError(receipt, day.date) : "item";
    if (!error && before && compareReceipts(before, receipt) >= 0) error = "order";
    let computed = "";
    try {
      computed = await entryHash(prev, receipt);
    } catch {
      computed = "";
    }
    if (!error && computed !== item.entry_hash) error = "hash";
    receipts.push({ ok: error === "", error, computed });
    prev = computed;
    if (receiptError(receipt, day.date) === "") {
      before = receipt;
      paths[receipt.path] += 1;
      if (receipt.prompt) prompts.add(receipt.prompt);
      workflows.add(receipt.workflow);
    }
  }
  if (receipts.some((r) => !r.ok)) problems.push("receipts");
  if (prev !== day.head) problems.push("head");
  const dayPrompts = Array.isArray(day.versions?.prompt) ? day.versions.prompt : [];
  const dayWorkflows = Array.isArray(day.versions?.workflow) ? day.versions.workflow : [];
  // The day object can be malformed too (its own check fails it): never throw on it, report it.
  const dp = isObject(day.paths) ? day.paths : null;
  if (!dp) problems.push("paths");
  if (file.dropped === 0) {
    if (dp && (paths.claude !== dp.claude || paths.rules !== dp.rules)) problems.push("paths");
    if ([...prompts].sort().join() !== dayPrompts.join() || [...workflows].sort().join() !== dayWorkflows.join()) problems.push("versions");
  } else {
    // Some receipts are gone: what is left must fit inside the day's counts and versions.
    if (dp && (paths.claude > dp.claude || paths.rules > dp.rules)) problems.push("paths");
    if ([...prompts].some((p) => !dayPrompts.includes(p)) || [...workflows].some((w) => !dayWorkflows.includes(w))) problems.push("versions");
  }
  return { ok: problems.length === 0, problems, receipts, head: prev };
}

/**
 * The tamper test (section 8, step 6). Changes one field of receipt k of days[at] in memory and recomputes: which
 * receipts of that day still match their published entry hash, the day's head and root, and the root each later
 * day would get if a forger rebuilt it on top (compared with the published, stamped one). `files` maps a date to
 * its receipts file; a later day whose full receipts are there is re-chained, otherwise its prev_root alone changes.
 */
export async function tamper(days, files, at, k, field, value) {
  const day = days[at];
  const file = files[day.date];
  const items = file.receipts.map((item, i) => (i === k ? { receipt: { ...item.receipt, [field]: value }, entry_hash: item.entry_hash } : item));
  let prev = file.start_hash;
  const receipts = [];
  for (const item of items) {
    prev = await entryHash(prev, item.receipt);
    receipts.push({ ok: prev === item.entry_hash, computed: prev, published: item.entry_hash });
  }
  const root = await rootOfHeader({ ...headerOf(day), head: prev });
  const later = [];
  let prevRoot = root;
  for (let j = at + 1; j < days.length; j++) {
    const d = days[j];
    // A later day that cannot be rebuilt (not an object, a header that does not canonicalise) ends the list; the
    // tampered day's own result still stands (review, 4 Nov 2026).
    try {
      if (!isObject(d)) throw new Error("day");
      let head = d.head;
      if (d.count === 0) head = prevRoot;
      else {
        const f = files[d.date];
        if (isObject(f) && f.dropped === 0 && Array.isArray(f.receipts)) {
          let h = prevRoot;
          for (const item of f.receipts) h = await entryHash(h, item.receipt);
          head = h;
        }
      }
      const r = await rootOfHeader({ ...headerOf(d), prev_root: prevRoot, head });
      later.push({ date: d.date, ok: r === d.root, root: r, published: d.root });
      prevRoot = r;
    } catch {
      later.push({ date: isObject(d) && typeof d.date === "string" ? d.date : "", ok: false, root: "", published: "", broken: true });
      break;
    }
  }
  return { receipts, head: prev, headOk: prev === day.head, root, rootOk: root === day.root, later };
}

/**
 * Built-in sample for the tamper test when no day has receipts: the design's worked example (section 4.9), the
 * genesis day 2026-11-04 with receipts 41 and 42 and the empty 2026-11-05.
 */
export async function sampleDays() {
  const P = await sha256Hex("example prompt");
  const W = await sha256Hex("example build");
  const r1 = { ares_found: true, category: "poptavka", checks: [], fallback: false, model: "claude-haiku-5-5", n: 41, path: "claude", priority: "stredni", prompt: P, reason: "", t: "2026-11-04T09:12:03.512Z", v: 1, workflow: W };
  const r2 = { ares_found: false, category: "spam", checks: ["ico_missing"], fallback: false, model: "", n: 42, path: "rules", priority: "nizka", prompt: "", reason: "daily_cap", t: "2026-11-04T17:40:55.007Z", v: 1, workflow: W };
  const e1 = await entryHash(ZERO, r1);
  const e2 = await entryHash(e1, r2);
  const h1 = { count: 2, date: "2026-11-04", head: e2, invalid: 0, paths: { claude: 1, rules: 1 }, prev_root: ZERO, v: 1, versions: { prompt: [P], workflow: [W] } };
  const d1 = { ...h1, root: await rootOfHeader(h1) };
  const h2 = { count: 0, date: "2026-11-05", head: d1.root, invalid: 0, paths: { claude: 0, rules: 0 }, prev_root: d1.root, v: 1, versions: { prompt: [], workflow: [] } };
  const d2 = { ...h2, root: await rootOfHeader(h2) };
  const file = { v: 1, date: d1.date, prev_root: ZERO, start_hash: ZERO, dropped: 0, receipts: [{ receipt: r1, entry_hash: e1 }, { receipt: r2, entry_hash: e2 }] };
  return { days: [d1, d2], files: { [d1.date]: file } };
}

/** A published file name is used as a link only when it is one of the allowed names for that day. */
export function fileName(kind, date, name) {
  const want = { day: `day-${date}.json`, ots: `day-${date}.json.ots`, receipts: `receipts-${date}.json` }[kind];
  return typeof name === "string" && name === want ? name : null;
}

/** Parses "#u-YYYY-MM-DD-N" (the result page's link): { date, n } or null. */
export function parseFragment(hash) {
  const m = /^#u-([0-9]{4}-[0-9]{2}-[0-9]{2})-([1-9][0-9]{0,15})$/.exec(hash || "");
  if (!m || !isDate(m[1]) || !Number.isSafeInteger(Number(m[2]))) return null;
  return { date: m[1], n: Number(m[2]) };
}

/** Czech plural: 1 účtenka, 2 to 4 účtenky, 0 and 5 or more účtenek. */
export function czPlural(n, one, few, many) {
  return n === 1 ? one : n >= 2 && n <= 4 ? few : many;
}
