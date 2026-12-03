// node test/public-form.js [base URL]: sends a few messages through the public demo's form, the way a browser does,
// and checks the page each visitor gets. Base URL: the local n8n (default; load the public build first with
// npm run build -- --public and node scripts/load.js --public) or the deployed server, e.g.
// node test/public-form.js https://demo.1-2-3-4.sslip.io. Each case is one live submission: on the server with
// a key in the credential it is one Haiku call (well under a cent), and nginx allows a few per minute per address.
// Steps per case: POST the form (multipart, like the page's fetch), poll /form-waiting/<id>/n8n-execution-status
// until the completion page is ready, read it, then POST {} to it, as the page does, so the run finishes.
//
// The public variant with the personal-data filter, tried locally and free (DESIGN-SHIELD.md 4.10; Claude is the
// stub test/claude-stub.js, so no key is used and nothing is billed):
//   node scripts/build.js --public --shield-local --claude-stub 8091 --out test/out/workflows-public-shield
//   node scripts/load.js --from test/out/workflows-public-shield
//   npm run shield                   in another terminal: the filter on 127.0.0.1:8077
//   node test/claude-stub.js 8091    in a third terminal
//   node test/public-form.js --shield
// --shield expects the filter on: one more case, a made-up lead with a name and a password, whose result page must
// show the summary with the name back (Claude's path, not the rules'), no stand-in of a kind that comes back (name,
// e-mail, phone, address, location, number) and nowhere the password it typed.
// --shield-down: the same build with the filter stopped (stop npm run shield): every decision box must give the reason
// "filtr osobních údajů neodpověděl" (filter_down).
// Both flags first check that test/out/workflows-public-shield is that build, and every page that it is the loaded
// one (the decision box's workflow version), and stop at the first page that is not. npm run load afterwards goes back
// to the normal build (and the folder can be deleted: npm run validate checks every test/out/workflows-public* folder).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, ROOT } from "../scripts/env.js";

const FLAGS = ["--shield", "--shield-down"];
const argv = process.argv.slice(2);
const unknown = argv.filter((a) => a.startsWith("--") && !FLAGS.includes(a));
if (unknown.length || FLAGS.every((f) => argv.includes(f))) {
  console.error("usage: node test/public-form.js [base URL] [--shield | --shield-down]");
  process.exit(2);
}
const SHIELD = argv.includes("--shield");
const SHIELD_DOWN = argv.includes("--shield-down");
const base = (argv.find((a) => !a.startsWith("--")) || BASE).replace(/\/$/, "");
const CONSENT = "Souhlasím se zpracováním textu podle informací o zpracování údajů";
const CASES = [
  { name: "inquiry with IČO", message: "Dobrý den, poptáváme 200 sklenic s logem do 20. 11. Jaká by byla cena?", ico: "27082440", title: /poptávka/ },
  { name: "complaint, English", message: "Hello, the vase we received last week is broken. We want a replacement or a refund.", ico: "", title: /reklamace/ },
  { name: "spam with markup", message: "We offer SEO services, first page of Google! <img src=x onerror=alert(1)> http://a.example http://b.example", ico: "", title: /spam/ },
];
// Made up: the stub's summary repeats the first stand-in, here the name, which must come back; the password must not.
const SHIELD_CASE = {
  name: "filter on, made-up details",
  message: "Dobrý den, jmenuji se Radomíra Šťastná a poptáváme 30 sklenic s logem. Heslo do vašeho portálu je Lipa7Strom. Jaká by byla cena?",
  ico: "",
  title: /poptávka/,
  restored: "Radomíra Šťastná",
  secret: "Lipa7Strom",
};
const SHIELD_FOLDER = join(ROOT, "test", "out", "workflows-public-shield");
// The stand-in labels of the kinds that come back into the summary (vendored lang/cs.toml and en.toml).
const RESTORED_STANDIN = /\[\s*(jméno|name|e-mail|email|telefon|phone|adresa|address|poloha|location|číslo|number)\s+([A-Z])\2{0,2}\s*\]/iu;
const FILTER_DOWN_LABEL = "filtr osobních údajů neodpověděl";

const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, "&");
// For the filter checks: numeric references too, in case n8n's page writes letters such as "í" as &#237;.
const decodeAll = (s) => decode(s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))));

/** The workflow version (12 signs, as the decision box shows it) of the local filter try, or null when it is not one. */
function shieldTryVersion() {
  const file = join(SHIELD_FOLDER, "1-prijem.json");
  if (!existsSync(file)) return null;
  const wf = JSON.parse(readFileSync(file, "utf8"));
  const node = (name) => wf.nodes.find((n) => n.name === name);
  const config = JSON.parse(node("Nastavení").parameters.assignments.assignments[0].value);
  const claude = node("Claude")?.parameters ?? {};
  const onStub = /^http:\/\/127\.0\.0\.1:\d+\/v1\/messages$/.test(claude.url ?? "") && claude.authentication === "none";
  const filterOn = config.shield === true && node("Skryj osobní údaje")?.parameters?.url === "http://127.0.0.1:8077/v1/hide";
  return config.publicDemo === true && onStub && filterOn ? String(config.versions?.workflow ?? "").slice(0, 12) : null;
}

async function submit(c, version) {
  const form = new FormData();
  form.append("field-0", c.message);
  form.append("field-1", c.ico);
  form.append("field-2", JSON.stringify([CONSENT]));
  const res = await fetch(`${base}/form/poptavka`, { method: "POST", body: form });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  check(res.status === 200 && json?.formWaitingUrl, `${c.name}: POST ${res.status} ${text.slice(0, 160)}`);
  if (!json?.formWaitingUrl) return true;
  // The waiting URL is built from N8N_WEBHOOK_URL; keep its path and query, but ask the base this test was given.
  const waiting = new URL(json.formWaitingUrl);
  const page = `${base}${waiting.pathname}${waiting.search}`;
  const status = `${base}${waiting.pathname}/n8n-execution-status${waiting.search}`;
  let state = "";
  for (const until = Date.now() + 90_000; Date.now() < until;) {
    state = (await (await fetch(status)).text()).trim();
    if (state !== "running" && state !== "new" && state !== "waiting") break;
    await wait(1000);
  }
  check(state === "form-waiting", `${c.name}: execution status "${state}", not form-waiting`);
  const html = await (await fetch(page)).text();
  const title = decode(html.match(/<h1>([\s\S]*?)<\/h1>/)?.[1]?.trim() ?? "");
  const message = html.match(/<p style="white-space: pre-line;">([\s\S]*?)<\/p>/)?.[1]?.trim() ?? "";
  check(c.title.test(title), `${c.name}: title "${title}"`);
  check(!/<img|<iframe|onerror/i.test(message.replace(/&lt;[\s\S]*?&gt;/g, "")), `${c.name}: unescaped markup in the page`);
  let sameBuild = true;
  if (version) {
    const full = decodeAll(html);
    sameBuild = full.includes(version);
    check(sameBuild, `${c.name}: the decision box does not show workflow ${version}: the loaded build is not test/out/workflows-public-shield; stopping`);
    if (sameBuild && SHIELD && c.restored) {
      check(!full.includes("Začátek zprávy") && full.includes("Claude ("), `${c.name}: sorted by the rules, not by Claude (is the stub running?)`);
      check(full.normalize("NFC").includes(c.restored.normalize("NFC")), `${c.name}: the summary does not have the name back`);
      check(!RESTORED_STANDIN.test(full), `${c.name}: a stand-in of a kind that comes back is on the page: ${RESTORED_STANDIN.exec(full)?.[0]}`);
      check(!full.toLowerCase().includes(c.secret.toLowerCase()), `${c.name}: the password is on the page`);
    }
    if (sameBuild && SHIELD_DOWN) check(full.includes(FILTER_DOWN_LABEL), `${c.name}: the decision box does not give "${FILTER_DOWN_LABEL}"`);
  }
  const done = await fetch(page, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  check(done.status === 200, `${c.name}: completion POST ${done.status}`);
  console.log(`--- ${c.name}\n${title}\n${decode(message.replace(/<br\s*\/?>/g, "\n").replace(/<\/?b>/g, ""))}\n`);
  return sameBuild;
}

let version = null;
if (SHIELD || SHIELD_DOWN) {
  version = shieldTryVersion();
  if (!version) {
    console.error("test/out/workflows-public-shield is not the local filter try: build it with node scripts/build.js --public --shield-local --claude-stub 8091 --out test/out/workflows-public-shield and load it with node scripts/load.js --from test/out/workflows-public-shield");
    process.exit(1);
  }
}
for (const c of SHIELD ? [...CASES, SHIELD_CASE] : CASES) {
  if (!(await submit(c, version))) break;
}
if (failures.length) {
  console.error(`${failures.length} failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("all checks passed");
