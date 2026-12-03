// node scripts/sync-shield.js [--from <dir>] [--check]: the vendored copy of the insurer demo's personal-data filter
// (DESIGN-SHIELD.md 4.2). Without --check it copies the files the filter needs from ../insurer-assistant-demo/assistant
// (or --from <dir>) into server/shield/vendor/assistant/, with CRLF turned into LF, and writes
// server/shield/SOURCE.json: each file's SHA-256 and the filter hash that build.js and server.py check. Review the
// diff in server/shield/vendor/ before building. Never edit vendor/ by hand: change the filter in the insurer repo.
// --check writes nothing. It compares the vendored copy with SOURCE.json and with the source folder and exits 1 on
// any drift (deploy.sh runs it). A missing source folder is only a warning while the copy matches SOURCE.json.
// Every file under vendor/ counts, bytecode included: Python would import a .pyc in place of the checked source, so
// one that SOURCE.json does not list is drift, and a sync removes it. A link (symbolic, or a Windows junction) on the
// way to or inside vendor/ is never followed: both modes refuse it before reading, writing or removing anything.
// --root <dir> works on another repo root, so the unit tests can try both modes without touching this one.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT } from "./env.js";

export const SHIELD = "server/shield";
export const DEFAULT_SOURCE = "../insurer-assistant-demo/assistant";
// The filter and what it imports; everything else it uses is the standard library (DESIGN-SHIELD.md section 2).
// Every lang/*.toml goes too, because lang.available() reads each TOML file in the folder.
const FIXED = [
  "__init__.py", "sensitive.py", "czech.py", "english.py", "lang/__init__.py", "lang/world_names.txt", "lang/more_first_names.txt",
];
const LICENCE =
  "The owner's own work, copied from their insurer-assistant-demo repo; in this repo it falls under this repo's MIT licence (LICENSE).";
const NOTE =
  "Written by scripts/sync-shield.js. Never edit vendor/ by hand: change the filter in the insurer repo, then sync and review the diff. " +
  "files: SHA-256 of each vendored file's LF text, by its path under vendor/. filter: SHA-256 of the lines '<sha256>  <path>' sorted by path, " +
  "each ending in a newline. server.py recomputes it at start and build.js writes it into config.versions.filter.";

const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** The bytes with every CRLF turned into LF, byte for byte (latin1 maps each byte to one character). */
export const lf = (buf) => Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** The filter hash over { path: sha256 }: the sorted "<sha256>  <path>" lines, each ending in a newline. */
export function filterHash(files) {
  const lines = Object.keys(files).sort(byPath).map((path) => `${files[path]}  ${path}`);
  return sha256(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
}

/** The names to copy from a source folder (relative to it), or null when the folder does not exist. */
export function sourceList(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  for (const name of FIXED) {
    if (!existsSync(join(dir, name))) throw new Error(`the source folder has no ${name}`);
  }
  const tomls = readdirSync(join(dir, "lang"))
    .filter((name) => name.endsWith(".toml") && statSync(join(dir, "lang", name)).isFile())
    .map((name) => `lang/${name}`);
  if (!tomls.length) throw new Error("the source folder has no lang/*.toml");
  return [...FIXED, ...tomls].sort(byPath);
}

/** { path under vendor/: sha256 of its LF text } for a source folder, by the same paths as the vendored copy. */
export function sourceHashes(dir, names = sourceList(dir)) {
  return Object.fromEntries(names.map((name) => [`assistant/${name}`, sha256(lf(readFileSync(join(dir, name))))]));
}

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/**
 * Everything under vendor/, walked without following a link: { files: { path: sha256 of its LF text }, crlf: [paths],
 * links: [paths] }. Bytecode is a file like any other, and a __pycache__ folder is an entry of its own ("<path>/"), so
 * neither can match SOURCE.json (server.py's vendor_hashes() does the same). Node reports a junction as a link too.
 */
export function vendoredHashes(root = ROOT) {
  const vendor = join(root, SHIELD, "vendor");
  const files = {};
  const crlf = [];
  const links = [];
  const top = lstatOrNull(vendor);
  if (top?.isSymbolicLink()) return { files, crlf, links: ["."] };
  if (!top?.isDirectory()) return { files, crlf, links };
  const visit = (dir, rel) => {
    for (const name of readdirSync(dir).sort(byPath)) {
      const path = rel ? `${rel}/${name}` : name;
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        links.push(path);
      } else if (info.isDirectory()) {
        if (name === "__pycache__") files[`${path}/`] = "bytecode folder";
        visit(full, path);
      } else {
        const buf = readFileSync(full);
        files[path] = sha256(lf(buf));
        if (buf.includes(13)) crlf.push(path);
      }
    }
  };
  visit(vendor, "");
  return { files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => byPath(a, b))), crlf, links };
}

/** The links on the way to vendor/ (server, server/shield, vendor/ itself) and inside it, as repo paths. */
export function linksAt(root = ROOT) {
  const on = ["server", SHIELD, `${SHIELD}/vendor`].filter((rel) => lstatOrNull(join(root, rel))?.isSymbolicLink());
  if (on.length) return on;
  return vendoredHashes(root).links.map((path) => `${SHIELD}/vendor/${path}`);
}

/** Throws unless `target`'s folder, links resolved, is vendor/ or inside it: nothing outside it is ever touched. */
function insideVendor(vendorReal, target) {
  const parent = realpathSync.native(dirname(target));
  if (parent !== vendorReal && !parent.startsWith(vendorReal + sep)) {
    throw new Error(`refusing to touch ${target}: it is not inside ${vendorReal}`);
  }
}

export function readSourceJson(root = ROOT) {
  const file = join(root, SHIELD, "SOURCE.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

const runGit = (args, cwd) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });

/**
 * Where the source files stand in git. { commit: null, note } when there is no commit to name (no repository, no
 * commits yet, or no git); otherwise { commit, dirty }, where dirty lists the names that are untracked or differ
 * from HEAD, staged or not. `run(args, cwd)` returns spawnSync's { status, stdout, error }, so tests can script it.
 */
export function gitState(dir, names, run = runGit) {
  const top = run(["rev-parse", "--show-toplevel"], dir);
  if (top.error) return { commit: null, note: "git was not available when this copy was taken" };
  if (top.status !== 0) return { commit: null, note: "the source folder was not in a git repository when this copy was taken" };
  const head = run(["rev-parse", "--verify", "--quiet", "HEAD"], dir);
  if (head.status !== 0) return { commit: null, note: "the source repo had no commits when this copy was taken" };
  const commit = head.stdout.trim();
  // ls-files and diff --relative both give paths relative to the source folder, as the names are.
  const tracked = new Set(run(["ls-files", "-z", "--", ...names], dir).stdout.split("\0").filter(Boolean));
  const diff = run(["diff", "--name-only", "-z", "--relative", "HEAD", "--", ...names], dir);
  if (diff.status !== 0) throw new Error("git diff failed in the source folder");
  const changed = new Set(diff.stdout.split("\0").filter(Boolean));
  return { commit, dirty: names.filter((name) => !tracked.has(name) || changed.has(name)) };
}

/** What differs between two { path: sha256 } maps, as lines for a person. */
function differences(want, have, wantName, haveName) {
  const out = [];
  for (const path of Object.keys({ ...want, ...have }).sort(byPath)) {
    if (!(path in have)) out.push(`${path}: in ${wantName}, missing in ${haveName}`);
    else if (!(path in want)) out.push(`${path}: in ${haveName}, not in ${wantName}`);
    else if (want[path] !== have[path]) out.push(`${path}: differs between ${wantName} and ${haveName}`);
  }
  return out;
}

const shown = (root, dir) => {
  const rel = relative(root, dir).replace(/\\/g, "/");
  return rel && !isAbsolute(rel) ? rel : dir.replace(/\\/g, "/");
};

/**
 * The copy. Returns an exit code; refuses (1) when git names source files that are untracked or changed. `state`
 * is gitState, replaceable so the tests can try a source repo with commits without making one.
 */
export function sync({ root = ROOT, from = DEFAULT_SOURCE, log = console.log, warn = console.warn, state = gitState } = {}) {
  const links = linksAt(root);
  if (links.length) {
    warn("sync-shield: refusing to sync, these are links (symbolic or junctions), which a sync would write and delete through:");
    for (const path of links) warn(`  ${path}`);
    warn("sync-shield: replace them with plain folders, then sync again.");
    return 1;
  }
  const src = resolve(root, from);
  const names = sourceList(src);
  if (!names) {
    warn(`sync-shield: no source folder at ${shown(root, src)}; nothing copied`);
    return 1;
  }
  const git = state(src, names);
  if (git.dirty?.length) {
    warn(`sync-shield: refusing to copy, these source files are untracked or changed against ${git.commit.slice(0, 12)}:`);
    for (const name of git.dirty) warn(`  ${name}`);
    warn("sync-shield: commit them in the insurer repo first (the owner's call), then sync again.");
    return 1;
  }
  if (git.commit === null) {
    warn(`sync-shield: warning: ${git.note}, so SOURCE.json records the file hashes and no commit id.`);
    warn("sync-shield: once the source has a commit with these files, sync again to record it.");
  }
  const files = sourceHashes(src, names);
  const filter = filterHash(files);
  const before = readSourceJson(root);
  const vendored = vendoredHashes(root).files;
  const gitRecord = git.commit === null ? { commit: null, note: git.note } : { commit: git.commit, note: "every copied file was tracked and unchanged at this commit" };
  const record = {
    source: shown(root, src),
    synced: new Date().toISOString(),
    files,
    filter,
    git: gitRecord,
    licence: LICENCE,
    python: ">=3.11",
    note: NOTE,
  };
  // Nothing new: keep the file as it is, so "synced" stays the time of the last real copy.
  const same = before && JSON.stringify({ ...before, synced: "" }) === JSON.stringify({ ...record, synced: "" })
    && differences(files, vendored, "the source", "vendor/").length === 0;
  if (same) {
    log(`sync-shield: already in sync, filter ${filter} (${names.length} files); nothing written`);
    return 0;
  }
  const vendor = join(root, SHIELD, "vendor");
  mkdirSync(vendor, { recursive: true });
  const vendorReal = realpathSync.native(vendor);
  // Remove what the source does not have: a stale lang/*.toml (it would still be read), any bytecode file and any
  // __pycache__ folder. linksAt() found no link, and each path is checked to stay inside vendor/ all the same.
  for (const path of Object.keys(vendored)) {
    const target = join(vendor, path.replace(/\/$/, ""));
    if (path in files || !lstatOrNull(target)) continue; // a file in a __pycache__ folder went with the folder
    insideVendor(vendorReal, target);
    rmSync(target, { recursive: path.endsWith("/"), force: true });
  }
  for (const name of names) {
    const target = join(vendor, "assistant", name);
    mkdirSync(dirname(target), { recursive: true });
    insideVendor(vendorReal, target);
    writeFileSync(target, lf(readFileSync(join(src, name))));
  }
  writeFileSync(join(root, SHIELD, "SOURCE.json"), `${JSON.stringify(record, null, 2)}\n`);
  log(`sync-shield: copied ${names.length} files from ${record.source}, filter ${filter}`);
  const old = before?.files ?? {};
  for (const path of Object.keys({ ...old, ...files }).sort(byPath)) {
    const what = !(path in old) ? "new" : !(path in files) ? "removed" : old[path] !== files[path] ? "changed" : "";
    if (what) log(`  ${what}: ${path}`);
  }
  log("sync-shield: review the diff in server/shield/vendor/, then build and load.");
  return 0;
}

/** The drift check. Returns an exit code: 0 in sync, 1 on any drift or a missing or broken SOURCE.json. */
export function check({ root = ROOT, from = null, log = console.log, warn = console.warn } = {}) {
  let record;
  try {
    record = readSourceJson(root);
  } catch {
    warn(`sync-shield --check: ${SHIELD}/SOURCE.json is not valid JSON`);
    return 1;
  }
  if (!record) {
    warn(`sync-shield --check: no ${SHIELD}/SOURCE.json; run node scripts/sync-shield.js`);
    return 1;
  }
  const links = linksAt(root);
  if (links.length) {
    warn("sync-shield --check: drift: these are links (symbolic or junctions), which are never followed:");
    for (const path of links) warn(`  ${path}`);
    return 1;
  }
  const problems = [];
  const { files, crlf } = vendoredHashes(root);
  problems.push(...differences(record.files ?? {}, files, "SOURCE.json", "vendor/"));
  if (filterHash(record.files ?? {}) !== record.filter) problems.push("SOURCE.json: its filter hash does not fit its file hashes");
  for (const path of crlf) warn(`sync-shield --check: warning: ${path} has CRLF line ends (the hashes are taken over LF)`);
  const src = resolve(root, from ?? record.source ?? DEFAULT_SOURCE);
  let names = null;
  try {
    names = sourceList(src);
  } catch (err) {
    problems.push(`the source folder ${shown(root, src)}: ${err.message}`);
  }
  if (names) {
    problems.push(...differences(sourceHashes(src, names), files, "the source", "vendor/"));
  } else if (!problems.length) {
    warn(`sync-shield --check: warning: no source folder at ${shown(root, src)}; checked the vendored copy against SOURCE.json only`);
  }
  if (problems.length) {
    warn("sync-shield --check: drift:");
    for (const line of problems) warn(`  ${line}`);
    warn("sync-shield --check: change the filter in the insurer repo, run node scripts/sync-shield.js and review the diff in server/shield/vendor/.");
    return 1;
  }
  if (names && record.git?.commit === null) {
    const git = gitState(src, names);
    if (git.commit) warn("sync-shield --check: warning: the source repo has a commit now; sync again to record its id.");
  }
  log(`sync-shield --check: ok, filter ${record.filter} (${Object.keys(files).length} files)`);
  return 0;
}

function main(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    if (at < 0) return null;
    if (!argv[at + 1] || argv[at + 1].startsWith("--")) {
      console.error(`sync-shield: ${flag} needs a value`);
      process.exit(2);
    }
    return argv[at + 1];
  };
  const known = new Set(["--check", "--from", "--root"]);
  for (const [at, arg] of argv.entries()) {
    if (arg.startsWith("--") && !known.has(arg)) {
      console.error(`sync-shield: unknown option ${arg}`);
      process.exit(2);
    }
    if (!arg.startsWith("--") && !["--from", "--root"].includes(argv[at - 1])) {
      console.error(`sync-shield: unexpected argument ${arg}`);
      process.exit(2);
    }
  }
  const root = value("--root") ? resolve(value("--root")) : ROOT;
  const from = value("--from");
  try {
    process.exit(argv.includes("--check") ? check({ root, from }) : sync({ root, from: from ?? DEFAULT_SOURCE }));
  } catch (err) {
    console.error(`sync-shield: ${err.message}`);
    process.exit(1);
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) main(process.argv.slice(2));
