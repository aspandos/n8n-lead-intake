// node scripts/compare-builds.js <before-dir> <after-dir> [--ignore-settings key,key]: whether two builds of the
// workflows behave the same when only the canvas changed (a layout change in build.js). For every JSON file in either
// folder it leaves out what only the editor shows: each node's position, the sticky notes, the workflow settings keys
// named in --ignore-settings (default timeSavedMode,timeSavedPerExecution, which only feed n8n's insights) and the
// workflow version in every "Nastavení" config (versions.workflow hashes build.js itself, so any edit changes it).
// Everything else must be equal: node names and order, types, versions, parameters, credentials, connections and the
// other settings. Positions still matter in one way: in n8n's v1 order the children of a node run topmost first (then
// rightmost), so the order each node's children would run in is compared too, with the editor's own comparator
// (n8n-core workflow-execute.js). Prints one line per file and each difference; exits 1 on any difference.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const STICKY = "n8n-nodes-base.stickyNote";
const args = process.argv.slice(2);
const flagAt = args.indexOf("--ignore-settings");
const IGNORED_SETTINGS = (flagAt >= 0 ? args[flagAt + 1] ?? "" : "timeSavedMode,timeSavedPerExecution").split(",").map((k) => k.trim()).filter(Boolean);
const dirs = args.filter((a, i) => !a.startsWith("--") && !(flagAt >= 0 && i === flagAt + 1));
if (dirs.length !== 2) {
  console.error("usage: node scripts/compare-builds.js <before-dir> <after-dir> [--ignore-settings key,key]");
  process.exit(2);
}
const [before, after] = dirs.map((d) => resolve(d));
for (const d of [before, after]) {
  if (!existsSync(d)) {
    console.error(`no such folder: ${d}`);
    process.exit(2);
  }
}

/** The workflow without what only the editor shows (see the header). */
function behaviour(wf) {
  const nodes = wf.nodes
    .filter((n) => n.type !== STICKY)
    .map((n) => {
      const { position, ...rest } = n;
      if (n.type === "n8n-nodes-base.set" && n.name.startsWith("Nastavení")) {
        const assignments = rest.parameters?.assignments?.assignments?.map((a) => {
          if (a.name !== "config") return a;
          const config = JSON.parse(a.value);
          if (config.versions) delete config.versions.workflow;
          return { ...a, value: config };
        });
        if (assignments) return { ...rest, parameters: { ...rest.parameters, assignments: { ...rest.parameters.assignments, assignments } } };
      }
      return rest;
    });
  const settings = Object.fromEntries(Object.entries(wf.settings ?? {}).filter(([k]) => !IGNORED_SETTINGS.includes(k)));
  return { ...wf, nodes, settings };
}

/** For each node with children, the order n8n's v1 execution would queue them in (all outputs together). */
function runOrder(wf) {
  const byName = new Map(wf.nodes.map((n) => [n.name, n]));
  const order = {};
  for (const [from, kinds] of Object.entries(wf.connections ?? {})) {
    const children = [];
    (kinds.main ?? []).forEach((targets, output) => {
      for (const t of targets ?? []) children.push({ name: t.node, output, position: byName.get(t.node)?.position ?? [0, 0] });
    });
    if (children.length < 2) continue;
    // The comparator exactly as n8n-core has it: lower on the canvas first in the list, which runs last.
    children.sort((a, b) => {
      if (a.position[1] < b.position[1]) return 1;
      if (a.position[1] > b.position[1]) return -1;
      if (a.position[0] > b.position[0]) return -1;
      return 0;
    });
    order[from] = children.map((c) => `${c.name} (output ${c.output})`);
  }
  return order;
}

/** Paths where a and b differ, at most `limit` of them. */
function differences(a, b, path = "", out = [], limit = 40) {
  if (out.length >= limit) return out;
  if (Object.is(a, b)) return out;
  const kind = (x) => (Array.isArray(x) ? "array" : x === null ? "null" : typeof x);
  if (kind(a) !== kind(b) || (kind(a) !== "object" && kind(a) !== "array")) {
    const show = (x) => {
      const s = JSON.stringify(x);
      return s === undefined ? "(missing)" : s.length > 120 ? `${s.slice(0, 117)}...` : s;
    };
    out.push(`${path || "(root)"}: ${show(a)} -> ${show(b)}`);
    return out;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) out.push(`${path}: ${a.length} items -> ${b.length} items`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      // Nodes are told apart by name, so a path through the node list names the node.
      const label = a[i]?.name !== undefined && a[i]?.name === b[i]?.name ? `[${JSON.stringify(a[i].name)}]` : `[${i}]`;
      differences(a[i], b[i], `${path}${label}`, out, limit);
    }
    return out;
  }
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) differences(a[key], b[key], path ? `${path}.${key}` : key, out, limit);
  return out;
}

const files = [...new Set([before, after].flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".json"))))].sort();
let bad = 0;
for (const file of files) {
  const [a, b] = [before, after].map((d) => (existsSync(join(d, file)) ? JSON.parse(readFileSync(join(d, file), "utf8")) : null));
  if (!a || !b) {
    bad++;
    console.log(`${file.padEnd(24)} only in ${a ? "before" : "after"}`);
    continue;
  }
  const found = [...differences(behaviour(a), behaviour(b)), ...differences(runOrder(a), runOrder(b)).map((d) => `run order: ${d}`)];
  if (found.length) bad++;
  const notes = (wf) => wf.nodes.filter((n) => n.type === STICKY).length;
  const moved = a.nodes.filter((n) => n.type !== STICKY && JSON.stringify(n.position) !== JSON.stringify(b.nodes.find((m) => m.name === n.name)?.position)).length;
  console.log(`${file.padEnd(24)} ${found.length ? "DIFFERENT" : "same behaviour"} (${moved} nodes moved, notes ${notes(a)} -> ${notes(b)})`);
  for (const d of found) console.log(`  - ${d}`);
}
process.exit(bad ? 1 : 0);
