// Renders the public demo's result page offline, the way n8n does: src/logic/visitor.js builds the text, n8n's own
// sanitisers and completion template (from node_modules) turn it into the page, with src/nodes/visitor.css.
//   node scripts/preview-result-page.mjs                        writes test/out/result-pages/*.html
//   node scripts/preview-result-page.mjs --chrome <chrome.exe>   also screenshots each at 390 and 1280 px wide
// One page per way a run ends: Claude with a firm, rules with an invalid IČO, spam, a rejected message. Every stored
// one has an example receipt, so the decision box shows.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./env.js";
import { visitorPage } from "../src/logic/visitor.js";
import { receiptRow } from "../src/logic/receipt.js";

const require = createRequire(import.meta.url);
const Handlebars = require("handlebars");
const { sanitizeHtml, sanitizeCustomCss, handleNewlines } = require("n8n-nodes-base/dist/nodes/Form/utils/utils.js");

const chromeAt = process.argv.indexOf("--chrome");
const chrome = chromeAt > 0 ? process.argv[chromeAt + 1] : null;
const out = join(ROOT, "test", "out", "result-pages");
mkdirSync(out, { recursive: true });

const templates = dirname(require.resolve("n8n/templates/form-trigger-completion.handlebars"));
for (const f of readdirSync(join(templates, "partials")).filter((f) => f.endsWith(".handlebars"))) {
  Handlebars.registerPartial(basename(f, ".handlebars"), readFileSync(join(templates, "partials", f), "utf8"));
}
const template = Handlebars.compile(readFileSync(join(templates, "form-trigger-completion.handlebars"), "utf8"));
const css = readFileSync(join(ROOT, "src", "nodes", "visitor.css"), "utf8");
const FIRM = { status: "found", firm: "Alza.cz a.s.", seat: "Jankovcova 1522/53, Praha 7", person: false, liquidation: false };
const DRAFT =
  "Dobrý den,\n\nděkujeme za Vaši poptávku. Zašleme Vám nabídku na 200 balení čokoládových preclíků a informace o dopravě.\n\n" +
  "Abychom mohli nabídku připravit co nejrychleji, potřebujeme upřesnit několik údajů: požadovanou variantu a hmotnost balení, " +
  "místo doručení a způsob dopravy, který preferujete.\n\nKonkrétní cenu, dostupnost a termín dodání Vám potvrdíme po ověření skladových zásob.\n\nS pozdravem\nTým firmy";

const cases = {
  "1-claude": {
    rejected: false,
    triage: { category: "poptavka", priority: "vysoka", summary: "Zákazník žádá cenu za 200 balení čokoládových preclíků s dodáním do pátku a informace o dopravě.", language: "cs", reply_draft: DRAFT },
    ares: FIRM,
    source: "ai",
    ai: { model: "claude-haiku-5-5" },
  },
  "2-rules": {
    rejected: false,
    triage: { category: "poptavka", priority: "stredni", summary: "Dobrý den, potřebuji čokoládové preclíky.", language: "cs", reply_draft: "Dobrý den,\n\nděkujeme za Vaši poptávku. Abychom mohli připravit nabídku, potřebujeme upřesnit rozsah, termín a případně množství. Ozveme se Vám nejpozději do dvou pracovních dnů.\n\nS pozdravem" },
    ares: { status: "invalid" },
    source: "rules",
  },
  "3-spam": {
    rejected: false,
    triage: { category: "spam", priority: "nizka", summary: "Nabídka SEO služeb a zpětných odkazů.", language: "en", reply_draft: "" },
    ares: { status: "skipped" },
    source: "ai",
    ai: { model: "claude-haiku-5-5" },
  },
  "4-rejected": { rejected: true, errors: ["message_missing", "consent_missing"] },
  // Claude's answer with no IČO given: the portfolio's /automation/ page shows this one, so no real firm appears there.
  "5-claude-no-ico": {
    rejected: false,
    triage: { category: "poptavka", priority: "vysoka", summary: "Zákazník žádá cenu za 200 balení čokoládových preclíků s dodáním do pátku a informace o dopravě.", language: "cs", reply_draft: DRAFT },
    ares: { status: "skipped" },
    source: "ai",
    ai: { model: "claude-haiku-5-5" },
  },
};

// The receipt row "Zapiš účtenku" would hand the page (example versions; the number and time come from n8n).
const VERSIONS = { prompt: "e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f", workflow: "151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449" };
const receipts = {
  "1-claude": { ai: { ok: true, model: "claude-haiku-5-5" }, id: 17, createdAt: "2026-11-04T17:03:12.512Z" },
  "2-rules": { ai: { ok: false, reason: "http_529 overloaded_error" }, flags: ["ico_invalid"], id: 18, createdAt: "2026-11-04T17:09:40.007Z" },
  "3-spam": { ai: { ok: true, model: "claude-haiku-5-5" }, id: 19, createdAt: "2026-11-04T18:00:00.000Z" },
  "5-claude-no-ico": { ai: { ok: true, model: "claude-haiku-5-5" }, flags: ["ico_missing"], id: 20, createdAt: "2026-11-04T19:21:05.300Z" },
};
const receiptFor = (name, result) => {
  const r = receipts[name];
  return r ? { ...receiptRow({ ...result, ai: r.ai, flags: r.flags || [] }, VERSIONS), id: r.id, createdAt: r.createdAt } : null;
};

for (const [name, result] of Object.entries(cases)) {
  const { title, message } = visitorPage(result, receiptFor(name, result));
  const html = template({
    title,
    message: handleNewlines(sanitizeHtml(message)),
    formTitle: "Poptávka (ukázka automatizace)",
    appendAttribution: false,
    dangerousCustomCss: sanitizeCustomCss(css),
  });
  const file = join(out, `${name}.html`);
  writeFileSync(file, html);
  if (!chrome) continue;
  // Headless Chrome's window is at least about 500 px wide, so the phone shot frames the page in a 390 px iframe.
  const frame = join(out, `${name}-390-frame.html`);
  writeFileSync(frame, `<!doctype html><body style="margin:0;background:#000"><iframe src="${name}.html" style="display:block;width:390px;height:2400px;border:0"></iframe>`);
  for (const [w, h, src, png] of [[520, 2400, frame, `${name}-390.png`], [1280, 2000, file, `${name}-1280.png`]]) {
    execFileSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", `--window-size=${w},${h}`, `--screenshot=${join(out, png)}`, pathToFileURL(src).href], { stdio: "ignore" });
  }
}
console.log(`result pages in ${out}`);
