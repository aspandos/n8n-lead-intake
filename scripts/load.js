// npm run load: imports the built workflows into the local n8n and publishes them (their webhooks, form and schedule
// go live within about 10 s, while n8n runs). Re-run it after every build: an import unpublishes the workflow.
// The first run also imports the empty credentials ("Anthropic (demo)", and "Google Sheets (demo)" for the optional
// Google Sheets copy) for the owner to fill in the editor.
// npm run load:test builds with the test webhooks on and loads that build instead; npm run load switches them off.
// --from <dir> (a folder under test/out/ only, e.g. a --public --shield-local build) loads that folder's workflows
// for a local try, except 4-uklid.json: the public clean-up deletes local rows older than 7 days, so a try never
// publishes it. npm run load goes back to the normal build afterwards.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { N8N_BIN, n8nEnv, ROOT } from "./env.js";

// The folder to load is settled before n8n is touched, so a wrong flag changes nothing.
const TEST = process.argv.includes("--test");
// --public loads the public demo build (server/workflows) into the local n8n, to try it before a deploy.
const PUBLIC = process.argv.includes("--public");
const FROM_AT = process.argv.indexOf("--from");
const FROM = FROM_AT > 0 ? process.argv[FROM_AT + 1] : undefined;
if (FROM_AT > 0 && (FROM === undefined || FROM.startsWith("--"))) throw new Error("--from needs a folder under test/out/");
if (FROM !== undefined && (TEST || PUBLIC)) throw new Error("--from cannot be combined with --test or --public");
const fromDir = FROM === undefined ? null : resolve(ROOT, FROM);
if (fromDir) {
  const rel = relative(resolve(ROOT, "test", "out"), fromDir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`--from loads only a folder under test/out/, not ${FROM}`);
}
const SKIP = fromDir ? new Set(["4-uklid.json"]) : new Set();
const dir = fromDir ?? (TEST ? join(ROOT, "test", "out", "workflows") : PUBLIC ? join(ROOT, "server", "workflows") : join(ROOT, "workflows"));
if (!existsSync(dir)) throw new Error(`${dir} is missing: run npm run build${TEST ? " -- --test" : PUBLIC ? " -- --public" : fromDir ? " -- <flags> --out <that folder>" : ""} first`);

// The CLI starts its own task broker; a different port keeps it from clashing with the running server.
const env = n8nEnv({ N8N_RUNNERS_BROKER_PORT: "5689" });
const cli = (...args) => execFileSync(process.execPath, [N8N_BIN, ...args], { env, cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Import each empty credential only once: a second import would wipe the key the owner pasted. Only the id is read
// from the file; the probe's export is deleted unread. Only n8n's own "not found" answer counts as missing: any other
// failure of the probe (a locked database, a busy broker port) stops the load before the import could overwrite a key.
const NOT_FOUND = "No credentials found with specified filters";
const CREDENTIALS = [
  ["anthropic-empty.json", "paste the API key in the editor (Credentials > Anthropic (demo))"],
  ["google-empty.json", "for the Google Sheets copy, fill in the service account in the editor (Credentials > Google Sheets (demo); README.md)"],
  ["salesforce-empty.json", "for the Salesforce record, paste the External Client App's Consumer Key and Secret in the editor and click Connect my account (Credentials > Salesforce (demo); README.md)"],
];
for (const [file, hint] of CREDENTIALS) {
  const credFile = join(ROOT, "credentials", file);
  if (!existsSync(credFile)) continue;
  const { id, name } = JSON.parse(readFileSync(credFile, "utf8"))[0];
  const probe = join(ROOT, "test", "out", "credential-probe.json");
  mkdirSync(join(ROOT, "test", "out"), { recursive: true });
  let exists = true;
  try {
    cli("export:credentials", `--id=${id}`, `--output=${probe}`);
  } catch (e) {
    rmSync(probe, { force: true });
    if (!`${e.stdout ?? ""}\n${e.stderr ?? ""}`.includes(NOT_FOUND)) {
      throw new Error(`load: could not check the credential ${name} (${id}); nothing was imported, so a key pasted in the editor stays. Check that n8n's database is not locked and try again.`);
    }
    exists = false;
  }
  rmSync(probe, { force: true });
  if (!exists) {
    cli("import:credentials", `--input=${credFile}`);
    console.log(`imported the empty credential ${name}: ${hint}`);
  }
}

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !SKIP.has(f)).sort()) {
  const wf = JSON.parse(readFileSync(join(dir, file), "utf8"));
  cli("import:workflow", `--input=${join(dir, file)}`);
  cli("publish:workflow", `--id=${wf.id}`);
  console.log(`imported and published ${wf.id} (${wf.name})`);
}
for (const file of SKIP) if (existsSync(join(dir, file))) console.log(`left out ${file}: a local try never publishes the public clean-up`);
// The public build's hourly clean-up deletes rows older than 7 days; switch it off when going back to another build
// (and on a --from try, in case an earlier --public load published it).
if (!PUBLIC) {
  try {
    cli("unpublish:workflow", "--id=LeadCleanup00001");
    console.log("unpublished LeadCleanup00001 (the public demo's clean-up)");
  } catch { /* never loaded here */ }
}
console.log("Webhooks, the form and the schedules are live about 10 s after this, if n8n is running (npm start).");
if (TEST) console.log("The test webhooks are on. Run npm run load afterwards to switch them off again.");
if (PUBLIC) console.log("The public demo build is loaded locally. Run npm run load afterwards to go back to the normal build.");
if (fromDir) console.log(`${FROM} is loaded locally for a try. Run npm run load afterwards to go back to the normal build.`);
