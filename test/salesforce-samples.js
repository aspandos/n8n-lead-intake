// node test/salesforce-samples.js: the sample leads of test/leads.json (the ones with consent) through the real form,
// one after another, on a --salesforce build, so the owner's Salesforce org gets one Lead per sample: firms ARES finds,
// a closed firm, messages without an IČO, spam (closed at once) and Hot, Warm and Cold ratings. It fills a demo org
// and gives a recipe that reacts to new Leads (Workato, Salesforce Flow) something to work on.
// Build and load first: npm run build -- --test --no-ai --salesforce, then node scripts/load.js --test (and npm run load
// afterwards). It refuses unless lead-test reports aiEnabled false and test/out/workflows is a --salesforce build, so it
// never calls Claude. Free: AI off, ARES is public, a Developer Edition org costs nothing. Every run adds Leads; delete
// them in the org (Setup > Mass Delete Records > Leads) when they are no longer wanted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, ROOT } from "../scripts/env.js";
import { SALESFORCE_FAIL_FIELD } from "../scripts/salesforce-gate.js";

const CLOSED = "25085638"; // WAGON BOHEMIA a.s., v likvidaci (as in test/e2e.js)
const NOT_FOUND = "99999994"; // valid checksum, 404 in ARES
const ico = (v) => (v === "__CLOSED__" ? CLOSED : v === "__NOTFOUND__" ? NOT_FOUND : v);
const CONSENT = JSON.stringify(["Souhlasím se zpracováním údajů pro vyřízení dotazu"]);
const RATING = { vysoka: "Hot", stredni: "Warm", nizka: "Cold" };

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
}
const tables = async () => (await post("/webhook/tables-test", {})).json ?? {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const leads = JSON.parse(readFileSync(join(ROOT, "test", "leads.json"), "utf8")).filter((c) => c.input.consent === true);
const probe = await post("/webhook/lead-test", { ...leads[0].input });
if (probe.status === 404 || probe.json?.aiEnabled !== false) {
  console.error("lead-test is off or reports AI on. Run npm run build -- --test --no-ai --salesforce, then node scripts/load.js --test.");
  process.exit(1);
}
const text = readFileSync(join(ROOT, "test", "out", "workflows", "1-prijem.json"), "utf8");
const config = JSON.parse(JSON.parse(text).nodes.find((n) => n.name === "Nastavení").parameters.assignments.assignments[0].value);
if (config.salesforceEnabled !== true || text.includes(SALESFORCE_FAIL_FIELD)) {
  console.error("test/out/workflows is not a --salesforce build. Run npm run build -- --test --no-ai --salesforce, then node scripts/load.js --test.");
  process.exit(1);
}

const before = await tables();
const knownReceipts = new Set((before.receipts || []).map((r) => r.id));
const knownMail = new Set((before.outbox || []).map((m) => m.id));
const stamp = String(Date.now());
const made = [];
for (const c of leads) {
  const email = `salesforce.vzorek+${c.id}.${stamp}@example.com`;
  const form = new FormData();
  form.append("field-0", c.input.name);
  form.append("field-1", c.input.email.includes("@") ? email : c.input.email);
  form.append("field-2", ico(c.input.ico));
  form.append("field-3", c.input.message);
  form.append("field-4", CONSENT);
  const res = await fetch(`${BASE}/form/poptavka`, { method: "POST", body: form });
  // Wait for this run's receipt before the next submission, so receipt numbers follow the order of the samples.
  let receipt;
  for (const until = Date.now() + 60_000; Date.now() < until && !receipt;) {
    const fresh = ((await tables()).receipts || []).filter((r) => !knownReceipts.has(r.id));
    receipt = fresh[0];
    if (!receipt) await sleep(1000);
  }
  if (receipt) knownReceipts.add(receipt.id);
  const name = receipt ? `Poptávka č. ${receipt.id} (${String(receipt.createdAt).slice(0, 10)})` : "-";
  made.push({ id: c.id, status: res.status, receipt, name });
  console.log(`${c.id.padEnd(18)} ${res.status}  ${receipt ? `${name}  ${receipt.category}/${receipt.priority} -> ${RATING[receipt.priority] ?? "?"}` : "no receipt within 60 s"}`);
}
// The Salesforce branch runs last in each run: give the last creates time to answer (or to leave an alert).
await sleep(15_000);
const alerts = ((await tables()).outbox || []).filter((m) => !knownMail.has(m.id) && m.druh === "chyba");
for (const a of alerts) console.log(`alert: ${a.predmet} | ${String(a.text ?? "").split("\n").find((l) => l.startsWith("Chyba:")) ?? ""}`);
const missing = made.filter((m) => !m.receipt);
console.log(`\n${made.length - missing.length} of ${made.length} stored, ${alerts.length} Salesforce alert(s). Hot: ${made.filter((m) => m.receipt?.priority === "vysoka").map((m) => m.name).join(", ") || "none"}`);
process.exit(missing.length || alerts.length ? 1 : 0);
