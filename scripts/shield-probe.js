// node scripts/shield-probe.js [--url <shield url>] [--show]: what the personal-data filter does to this demo's own
// messages, free and without n8n. It starts server/shield/server.py on a free loopback port (or uses a running
// service with --url), sends every message of test/eval/messages.json and test/leads.json through /v1/hide in the
// language detectLanguage() gives ("en" for English, "cs" for Czech and everything else, as the workflow does), and
// prints per message id whether the text changed and which kinds were hidden, then "the filter changed N of M
// (ids)". Those messages are made up, so --show may print the hidden text as well. Exits 1 if a call fails.
// --set pii runs test/eval/messages-pii.json instead (made-up messages with labelled details) and also gives the
// recall per kind against each message's "details": a detail counts as hidden when none of its words of three signs
// or more is left in the hidden text (detailWordsLeft in test/eval/run.js, the insurer's still_there rule), and the
// messages where something stayed. It also says which kind each hidden detail was held under (heldKinds): a detail
// held under another kind than its label still counts as hidden, so those are listed, and the kinds the set covers
// are counted by what the filter held, not by the labels. A kept kind held under a kind that comes back into the
// summary is tried against /v1/restore, which says whether its value would come back. Exits 1 as well if a labelled
// detail is not in its message.
// --set blind runs test/eval/messages-blind.json the same way: 30 made-up messages written by an agent that never saw
// the filter, its rules or the other sets, so its recall is the one the rules were not tuned on. Its messages also
// list `keep`, ordinary business words that must stay visible (a firm that sounds like a name, a delivery date), and
// the probe counts the ones the filter hid; its recall is also given per language the message is written in
// (cs, en, sk, de, mixed), since Slovak, German and mixed text go to the Czech filter. Rules were then written for the
// misses of that set, so it is blind no more; --set blind2 runs test/eval/messages-blind-2.json, written the same way
// by another model after those rules, which was their blind measure. Rules were written for its misses too, and
// --set blind3 (test/eval/messages-blind-3.json, written before they were final and read only after) measures them.
// The same was done once more: rules for set 3's misses, measured by --set blind4 (test/eval/messages-blind-4.json).
// Then the insurer filter itself gained open first-name lists and health and personal phrase rules, measured by
// --set blind5 (test/eval/messages-blind-5.json). --set blind6 (test/eval/messages-blind-6.json) was written on 11 Nov 2026
// by a local model on the owner's PC (Gemma 4 12B, ../insurer-assistant-demo/scripts/local/filter_samples.py --leads).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./env.js";
import { shieldHealth, startShield } from "./shield.js";
import { detectLanguage } from "../src/logic/triage-rules.js";
import { KINDS, RESTORED_KINDS, detailWordsLeft, heldKinds, standInKind } from "../test/eval/run.js";

const argv = process.argv.slice(2);
const SHOW = argv.includes("--show");
const urlAt = argv.indexOf("--url");
const GIVEN = urlAt >= 0 ? argv[urlAt + 1] : null;
const setAt = argv.indexOf("--set");
// The labelled sets (made-up messages with their details); PII is true for either.
const LABELLED = {
  pii: "test/eval/messages-pii.json",
  blind: "test/eval/messages-blind.json",
  blind2: "test/eval/messages-blind-2.json",
  blind3: "test/eval/messages-blind-3.json",
  blind4: "test/eval/messages-blind-4.json",
  blind5: "test/eval/messages-blind-5.json",
  blind6: "test/eval/messages-blind-6.json",
};
const PII = setAt >= 0;
for (const [at, arg] of argv.entries()) {
  if (!["--show", "--url", "--set"].includes(arg) && argv[at - 1] !== "--url" && argv[at - 1] !== "--set") {
    console.error(`shield-probe: unknown argument ${arg}`);
    process.exit(2);
  }
}
if (urlAt >= 0 && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(GIVEN ?? "")) {
  console.error("shield-probe: --url takes a loopback address such as http://127.0.0.1:8077");
  process.exit(2);
}
if (PII && !Object.hasOwn(LABELLED, argv[setAt + 1] ?? "")) {
  console.error(`shield-probe: --set takes ${Object.entries(LABELLED).map(([name, path]) => `${name} (${path})`).join(", ")}; without it the probe runs messages.json and leads.json`);
  process.exit(2);
}

const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const SETS = PII
  ? [{ name: LABELLED[argv[setAt + 1]], items: read(LABELLED[argv[setAt + 1]]).messages.map((m) => ({ id: m.id, text: m.message, details: m.details ?? [], keep: m.keep ?? [], written: m.label?.language ?? "" })) }]
  : [
      { name: "test/eval/messages.json", items: read("test/eval/messages.json").messages.map((m) => ({ id: m.id, text: m.message })) },
      { name: "test/leads.json", items: read("test/leads.json").map((l) => ({ id: l.id, text: l.input?.message })) },
    ];
// --set pii: per kind and language, how many labelled details there were, how many the filter hid and how many of
// those it held as their own kind; the details held as another kind; the kinds it held a labelled detail as.
const recall = new Map();
const stayed = [];
const otherKind = [];
const heldAs = new Set();
// The blind set: recall per language the message is written in, and the `keep` words the filter hid all the same.
const byWritten = new Map();
const overHidden = [];
let keepSeen = 0;
let unlabelled = 0;

let service = null;
let url = GIVEN;
let filter = null;
if (GIVEN) {
  const health = await shieldHealth(GIVEN, 3000);
  if (!health.ok) {
    console.error(`shield-probe: no personal-data filter answers on ${GIVEN}`);
    process.exit(1);
  }
  filter = health.filter;
} else {
  const lines = [];
  service = startShield({ port: 0, log: (line) => lines.push(line) });
  try {
    ({ url, filter } = await service.ready);
  } catch (err) {
    console.error(`shield-probe: the service did not start: ${err.message}`);
    for (const line of lines) console.error(`  ${line}`);
    process.exit(1);
  }
}

async function call(path, body) {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, body: await res.json() };
}
const hide = (lang, text) => call("/v1/hide", { v: 1, lang, text });

/**
 * Whether the restore puts a value back into the summary for these held stand-ins (a summary of just the stand-ins):
 * "comes back", "stays a stand-in", or the error.
 */
async function restoresInSummary(lang, held) {
  const tokens = Object.keys(held);
  const { status, body } = await call("/v1/restore", { v: 1, lang, held, values: { summary: tokens.join(" ") } });
  if (status !== 200) return `restore error ${status} ${body?.error ?? ""}`;
  return tokens.every((t) => body.values.summary.includes(t)) ? "stays a stand-in" : "comes back";
}

let failed = 0;
const totals = { changed: [], count: 0 };
console.log(`shield-probe: filter ${filter} at ${url}${GIVEN ? "" : " (started for this run)"}`);
try {
  for (const set of SETS) {
    console.log(`\n${set.name}`);
    const changed = [];
    let count = 0;
    for (const { id, text, details, keep, written } of set.items) {
      if (typeof text !== "string" || !text.trim()) {
        console.log(`  ${id.padEnd(18)} skipped (no text)`);
        continue;
      }
      count++;
      const lang = detectLanguage(text) === "en" ? "en" : "cs";
      const { status, body } = await hide(lang, text);
      if (status !== 200) {
        failed++;
        console.log(`  ${id.padEnd(18)} ${lang}  error ${status} ${body?.error ?? ""}`);
        continue;
      }
      const differs = body.text !== text.normalize("NFC");
      if (differs) changed.push(id);
      const held = Object.keys(body.held).length;
      const what = differs ? `changed    ${body.kinds.join(", ") || "(a typed stand-in put in round brackets)"}${held ? ` (${held} held)` : ""}` : "unchanged";
      console.log(`  ${id.padEnd(18)} ${lang}  ${what}`);
      if (SHOW && differs) console.log(`      ${body.text.replace(/\s+/g, " ")}`);
      if (details) {
        // The made-up words that stayed are printed, so a miss can be read without --show.
        const missed = [];
        for (const d of details) {
          if (!text.includes(d.value)) {
            unlabelled++;
            console.log(`      label error: a ${d.kind} detail is not in the message as typed`);
            continue;
          }
          const key = `${d.kind}/${lang}`;
          const cell = recall.get(key) ?? { kind: d.kind, lang, seen: 0, hidden: 0, own: 0 };
          recall.set(key, cell);
          cell.seen++;
          const inWritten = byWritten.get(written) ?? { seen: 0, hidden: 0 };
          byWritten.set(written, inWritten);
          inWritten.seen++;
          const left = detailWordsLeft(d.value, body.text);
          if (left.length) {
            missed.push(`${d.kind} (${left.join(" ")})`);
            continue;
          }
          cell.hidden++;
          inWritten.hidden++;
          const kinds = heldKinds(d.value, body.held);
          for (const k of kinds) heldAs.add(k);
          if (kinds.includes(d.kind)) {
            cell.own++;
            continue;
          }
          // Held under another kind: the restore follows the held kind, so a kept kind held as one that comes back
          // is asked of the service itself (server.py's own checks on the value may still keep it).
          let back = "";
          if (!RESTORED_KINDS.includes(d.kind) && kinds.some((k) => RESTORED_KINDS.includes(k))) {
            const held = Object.fromEntries(Object.entries(body.held).filter(([token, v]) => RESTORED_KINDS.includes(standInKind(token)) && detailWordsLeft(d.value, v).length));
            back = `; in the summary it ${await restoresInSummary(lang, held)}`;
          }
          otherKind.push(`${id} ${d.kind} held as ${kinds.join(" and ") || "?"}${back}`);
        }
        if (missed.length) stayed.push(id);
        console.log(`      caught ${details.length - missed.length}/${details.length}${missed.length ? `, stayed: ${missed.join(", ")}` : ""}`);
      }
      if (keep?.length) {
        const lost = keep.filter((k) => !body.text.includes(k.normalize("NFC")));
        keepSeen += keep.length;
        if (lost.length) overHidden.push(`${id} (${lost.join(" | ")})`);
        console.log(`      kept ${keep.length - lost.length}/${keep.length} business words${lost.length ? `, hidden: ${lost.join(" | ")}` : ""}`);
      }
    }
    console.log(`  the filter changed ${changed.length} of ${count}${changed.length ? ` (${changed.join(", ")})` : ""}`);
    totals.changed.push(...changed);
    totals.count += count;
  }
  if (PII) {
    console.log("\nrecall per kind (hidden when none of a detail's words of three signs or more is left; as itself: of those, held under its own kind):");
    console.log(`  ${"kind".padEnd(14)}${"cs".padStart(8)}${"en".padStart(8)}${"all".padStart(8)}${"as itself".padStart(11)}`);
    const cells = [...recall.values()];
    const sum = (list) => list.reduce((a, c) => ({ seen: a.seen + c.seen, hidden: a.hidden + c.hidden, own: a.own + c.own }), { seen: 0, hidden: 0, own: 0 });
    const show = (t) => (t.seen ? `${t.hidden}/${t.seen}` : "-");
    for (const kind of [...new Set(cells.map((c) => c.kind))].sort()) {
      const of = (lang) => sum(cells.filter((c) => c.kind === kind && (!lang || c.lang === lang)));
      console.log(`  ${kind.padEnd(14)}${show(of("cs")).padStart(8)}${show(of("en")).padStart(8)}${show(of()).padStart(8)}${`${of().own}/${of().hidden}`.padStart(11)}`);
    }
    const all = sum(cells);
    console.log(`  caught ${all.hidden} of ${all.seen} details (${all.seen ? Math.round((1000 * all.hidden) / all.seen) / 10 : 0} %), ${all.own} of them under their own kind`);
    console.log(`  something stayed in ${stayed.length} of ${totals.count} messages${stayed.length ? ` (${stayed.join(", ")})` : ""}`);
    if ([...byWritten.keys()].some((w) => !["cs", "en"].includes(w))) {
      const rows = [...byWritten.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([w, t]) => `${w || "?"} ${t.hidden}/${t.seen}`);
      console.log(`  by the language the message is written in: ${rows.join(", ")}`);
    }
    if (keepSeen) console.log(`  business words hidden all the same: ${overHidden.length ? `in ${overHidden.length} messages: ${overHidden.join("; ")}` : "none"} (of ${keepSeen} listed)`);
    console.log(`  held under another kind: ${otherKind.length ? otherKind.join("; ") : "none"}`);
    // Coverage by what the filter held, not by the labels: a kind it never held a labelled detail as is untested here.
    const labelled = new Set(cells.map((c) => c.kind));
    const ownKinds = new Set(cells.filter((c) => c.own > 0).map((c) => c.kind));
    const untested = KINDS.filter((k) => !ownKinds.has(k));
    console.log(`  kinds: ${labelled.size} of ${KINDS.length} labelled, ${ownKinds.size} held as themselves${untested.length ? ` (never: ${untested.join(", ")})` : ""}, ${heldAs.size} held in all`);
  }
  console.log(`\nshield-probe: the filter changed ${totals.changed.length} of ${totals.count} (${totals.changed.join(", ") || "none"})`);
} finally {
  service?.child.kill();
}
if (unlabelled) {
  console.error(`shield-probe: ${unlabelled} labelled details are not in their messages`);
  process.exit(1);
}
if (failed) {
  console.error(`shield-probe: ${failed} calls failed`);
  process.exit(1);
}
