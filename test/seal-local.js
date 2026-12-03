// node test/seal-local.js [--now <ISO time>] [--dir <folder>] <date> [<date> ...]
// A local stand-in for the publish step of the server's cron job (server/overeni/demo-seal.py), for trying the seal
// workflow on this PC: no OpenTimestamps, no trim, no index. For each date in order it asks the running n8n to seal
// the day (POST /webhook/pecet-dne; with --now, POST /webhook/pecet-test with that time, which needs
// npm run load:test), recomputes the answer here with node:crypto, and writes day-<date>.json (create-only, the exact
// bytes) and receipts-<date>.json (only when the day has receipts) to test/out/receipts-local/ (git-ignored).
// prev_root is the root of day-<date - 1>.json in that folder, or zeros when the folder has no day file yet (the
// genesis). A date already sealed there is skipped.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BASE, ROOT } from "../scripts/env.js";

const argv = process.argv.slice(2);
const opt = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv.splice(i, 2)[1] : undefined;
};
const now = opt("--now");
const dir = resolve(ROOT, opt("--dir") || "test/out/receipts-local");
const dates = argv;
if (!dates.length || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
  console.error("usage: node test/seal-local.js [--now <ISO time>] [--dir <folder>] <YYYY-MM-DD> [...]");
  process.exit(2);
}
mkdirSync(dir, { recursive: true });

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const sortDeep = (x) => (Array.isArray(x) ? x.map(sortDeep) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortDeep(x[k])])) : x);
const C = (x) => JSON.stringify(sortDeep(x));
const dayBefore = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

for (const date of dates) {
  const dayPath = join(dir, `day-${date}.json`);
  if (existsSync(dayPath)) {
    console.log(`${date}: already sealed (${dayPath})`);
    continue;
  }
  const prevPath = join(dir, `day-${dayBefore(date)}.json`);
  const anyDay = readdirSync(dir).some((f) => /^day-\d{4}-\d{2}-\d{2}\.json$/.test(f));
  if (!existsSync(prevPath) && anyDay) throw new Error(`${date}: ${prevPath} is missing; days are never skipped`);
  const prevRoot = existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, "utf8")).root : "0".repeat(64);
  const hook = now ? "pecet-test" : "pecet-dne";
  const res = await fetch(`${BASE}/webhook/${hook}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(now ? { date, prev_root: prevRoot, now } : { date, prev_root: prevRoot }),
  });
  const text = await res.text();
  if (res.status === 409) {
    console.log(`${date}: 409, the day is not over until 00:30 UTC of the next day`);
    break;
  }
  if (res.status !== 200) throw new Error(`${date}: ${hook} answered ${res.status}: ${text.slice(0, 200)}`);
  const body = JSON.parse(text);
  // Recompute: every entry hash from prev_root, the header and its root, the exact day file text.
  let prev = prevRoot;
  const receipts = body.receipts_file.receipts.map((e) => e.receipt);
  body.receipts_file.receipts.forEach((e, i) => {
    prev = sha(`uctenka/1\n${prev}\n${C(e.receipt)}`);
    if (prev !== e.entry_hash) throw new Error(`${date}: entry hash ${i + 1} differs`);
  });
  const distinct = (key) => [...new Set(receipts.map((r) => r[key]).filter(Boolean))].sort();
  const header = {
    count: receipts.length, date, head: prev, invalid: body.day.invalid,
    paths: { claude: receipts.filter((r) => r.path === "claude").length, rules: receipts.filter((r) => r.path === "rules").length },
    prev_root: prevRoot, v: 1, versions: { prompt: distinct("prompt"), workflow: distinct("workflow") },
  };
  const dayFile = `${C({ ...header, root: sha(`den/1\n${C(header)}`) })}\n`;
  if (dayFile !== body.day_file) throw new Error(`${date}: the day file differs from the one recomputed here`);
  if (body.rows.length !== header.count + header.invalid) throw new Error(`${date}: ${body.rows.length} rows, ${header.count} receipts and ${header.invalid} invalid`);
  if (header.count > 0) writeFileSync(join(dir, `receipts-${date}.json`), `${JSON.stringify(body.receipts_file, null, 2)}\n`);
  writeFileSync(dayPath, body.day_file, { flag: "wx" });
  console.log(`${date}: ${header.count} receipts, ${header.invalid} invalid, root ${JSON.parse(body.day_file).root} -> ${dayPath}${header.count ? ` and receipts-${date}.json` : ""}`);
}
