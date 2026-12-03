import {
  chainReceipts, compareReceipts, dayFileText, dayHeader, dayObject, dayStartMs, isHex64, isUtcDate, receiptError,
  receiptsFile, rootInput, rowToReceipt, shiftUtcDate, createdAtToT,
} from "./receipts.js";
import { sha256Hex } from "./sha256.js";

// The nightly seal in n8n ("Poptávky 5: pečeť dne", DESIGN-RECEIPTS.md sections 4.8 and 5): Code node
// "Zkontroluj den" checks the request, "Účtenky dne" reads the rows from day D - 1 00:00 UTC to day D + 1 00:00 UTC,
// and "Zapečeť den" builds the answer. n8n only reads and computes; the host cron job (demo-seal) recomputes
// everything, writes the files and stamps them.

const SEAL_OPENS_MS = 24.5 * 3600000; // a day can be sealed from 00:30 UTC of the next day
// The columns a seal answer may repeat in `rows`: the receipt columns and n8n's system columns. A column added to
// the table by hand never leaves n8n this way.
const SEAL_ROW_COLUMNS = ["id", "createdAt", "updatedAt", "v", "path", "reason", "model", "fallback", "category", "priority", "checks", "ares_found", "prompt", "workflow"];

const sealError = (status, error) => ({ ok: false, status, body: { ok: false, error } });

/**
 * The seal request ({date, prev_root}, plus "rows" on the test webhook) at time nowMs: { ok: false, status, body }
 * for 400 or 409, else { ok: true, date, prevRoot, from, to, source, rows }. `from` and `to` end in Z, because the
 * Data Table node parses them in n8n's main process, which runs in Prague time.
 */
export function checkSealRequest(body, nowMs, { test = false } = {}) {
  const b = body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};
  if (!isUtcDate(b.date) || !isHex64(b.prev_root)) return sealError(400, "bad_request");
  const start = dayStartMs(b.date);
  if (!(nowMs >= start + SEAL_OPENS_MS)) return sealError(409, "day_not_over");
  const rows = test && Array.isArray(b.rows) ? b.rows : null;
  return {
    ok: true,
    date: b.date,
    prevRoot: b.prev_root,
    from: new Date(start - 86400000).toISOString(),
    to: new Date(start + 86400000).toISOString(),
    source: rows ? "test" : "table",
    rows,
  };
}

function sealRow(row) {
  const out = {};
  for (const k of SEAL_ROW_COLUMNS) if (k in row) out[k] = row[k];
  return out;
}

/**
 * Seals day `date` from the rows read for it (days D - 1 and D): { status, body } with the 200 body of section 4.8.
 * The empty {} item that "always output data" adds is dropped. Rows of D - 1 are only counted; a row of any other
 * day, or one with no valid createdAt, means the read was wrong: 500, and nothing is sealed. A row of D that breaks
 * a rule of 4.2 is left out of the chain and counted in `invalid`. Deterministic: the same rows in any order and the
 * same prev_root give byte-identical day_file and receipts.
 */
export function sealDay({ date, prevRoot, rows }) {
  if (!isUtcDate(date) || !isHex64(prevRoot)) return { status: 400, body: { ok: false, error: "bad_request" } };
  const before = shiftUtcDate(date, -1);
  const dayRows = [];
  let previous = 0;
  let outside = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      outside++;
      continue;
    }
    if (Object.keys(row).length === 0) continue;
    const day = createdAtToT(row.createdAt).slice(0, 10);
    if (day === date) dayRows.push(row);
    else if (day === before) previous++;
    else outside++;
  }
  if (outside) return { status: 500, body: { ok: false, error: "rows_outside_day", rows_outside: outside } };
  const valid = [];
  const invalidIds = [];
  let invalid = 0;
  for (const row of dayRows) {
    const receipt = rowToReceipt(row);
    if (receiptError(receipt, date) === "") {
      valid.push(receipt);
    } else {
      invalid++;
      if (Number.isSafeInteger(row.id) && row.id >= 0) invalidIds.push(row.id);
    }
  }
  valid.sort(compareReceipts);
  invalidIds.sort((a, b) => a - b);
  const { entries } = chainReceipts(valid, prevRoot, sha256Hex);
  const header = dayHeader({ date, prevRoot, entries, invalid });
  const day = dayObject(header, sha256Hex(rootInput(header)));
  return {
    status: 200,
    body: {
      ok: true,
      date,
      day,
      day_file: dayFileText(day),
      receipts_file: receiptsFile(date, prevRoot, entries),
      rows: dayRows.map(sealRow),
      previous_day_rows: previous,
      invalid_ids: invalidIds,
    },
  };
}
