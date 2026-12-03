// Renders the public demo's form offline, the way n8n serves it: the Form Trigger's settings from the public build
// (server/workflows/1-prijem.json, so run `node scripts/build.js --public` first) go through n8n's own prepareFormData
// and form template (from node_modules), with src/nodes/form.css. Nothing is submitted; the page's script stays inert
// on file://.
//   node scripts/preview-form-page.mjs                        writes test/out/form-page/form.html
//   node scripts/preview-form-page.mjs --chrome <chrome.exe>   also screenshots it at 390 and 1280 px wide
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./env.js";

const require = createRequire(import.meta.url);
const Handlebars = require("handlebars");
const { prepareFormData, sanitizeHtml, handleNewlines } = require("n8n-nodes-base/dist/nodes/Form/utils/utils.js");

const chromeAt = process.argv.indexOf("--chrome");
const chrome = chromeAt > 0 ? process.argv[chromeAt + 1] : null;
const out = join(ROOT, "test", "out", "form-page");
mkdirSync(out, { recursive: true });

const templates = dirname(require.resolve("n8n/templates/form-trigger.handlebars"));
for (const f of readdirSync(join(templates, "partials")).filter((f) => f.endsWith(".handlebars"))) {
  Handlebars.registerPartial(basename(f, ".handlebars"), readFileSync(join(templates, "partials", f), "utf8"));
}
// The two helpers the template calls; n8n registers its own when it serves the page.
Handlebars.registerHelper("eq", (a, b) => a === b);
Handlebars.registerHelper("includes", (list, item) => Array.isArray(list) && list.includes(item));
const template = Handlebars.compile(readFileSync(join(templates, "form-trigger.handlebars"), "utf8"));

const workflow = JSON.parse(readFileSync(join(ROOT, "server", "workflows", "1-prijem.json"), "utf8"));
const node = workflow.nodes.find((n) => n.type === "n8n-nodes-base.formTrigger");
const p = node.parameters;
const html = template(
  prepareFormData({
    formTitle: p.formTitle,
    // as the Form Trigger does before rendering
    formDescription: handleNewlines(sanitizeHtml(p.formDescription)),
    formFields: p.formFields.values,
    testRun: false,
    query: {},
    appendAttribution: p.options.appendAttribution,
    buttonLabel: p.options.buttonLabel,
    customCss: p.options.customCss,
    nodeVersion: node.typeVersion,
  }),
);
const file = join(out, "form.html");
writeFileSync(file, html);

if (chrome) {
  // Headless Chrome's window is at least about 500 px wide, so the phone shot frames the page in a 390 px iframe.
  const frame = join(out, "form-390-frame.html");
  writeFileSync(frame, `<!doctype html><body style="margin:0;background:#000"><iframe src="form.html" style="display:block;width:390px;height:1400px;border:0"></iframe>`);
  for (const [w, h, src, png] of [[520, 1400, frame, "form-390.png"], [1280, 1100, file, "form-1280.png"]]) {
    execFileSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", `--window-size=${w},${h}`, `--screenshot=${join(out, png)}`, pathToFileURL(src).href], { stdio: "ignore" });
  }
}
console.log(`form page in ${out}`);
