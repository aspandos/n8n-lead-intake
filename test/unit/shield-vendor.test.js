import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { filterHash, gitState, sourceHashes, sourceList, sync } from "../../scripts/sync-shield.js";
import { shieldCommand } from "../../scripts/shield.js";

// The vendored personal-data filter (server/shield/vendor/, DESIGN-SHIELD.md 4.2). A hand edit of the copy fails
// here; a change in the insurer folder only warns here, and deploy.sh's `sync-shield.js --check` stops on it.
const SHIELD = join(ROOT, "server", "shield");
const SOURCE = JSON.parse(readFileSync(join(SHIELD, "SOURCE.json"), "utf8"));
const OUT = join(ROOT, "test", "out", "unit-shield-vendor");
const SYNC = join(ROOT, "scripts", "sync-shield.js");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const lf = (buf) => Buffer.from(buf.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Every file under vendor/ with the hash of its LF text, walked here on its own rather than through sync-shield.js.
 * Nothing is left out: a .pyc or a __pycache__ folder would be imported in place of the checked source, and a link
 * (Node reports a junction as one) can point anywhere, so each shows up as an entry SOURCE.json does not have.
 */
function walk(dir, base = dir, out = {}) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const path = full.slice(base.length + 1).replace(/\\/g, "/");
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      out[path] = "link";
    } else if (info.isDirectory()) {
      if (name === "__pycache__") out[`${path}/`] = "bytecode folder";
      walk(full, base, out);
    } else {
      out[path] = sha(lf(readFileSync(full)));
    }
  }
  return out;
}

test("every vendored file and the filter hash match SOURCE.json (no bytecode, no links)", () => {
  assert.ok(!lstatSync(join(SHIELD, "vendor")).isSymbolicLink(), "server/shield/vendor is a link");
  const files = walk(join(SHIELD, "vendor"));
  assert.deepEqual(Object.keys(files).sort(byPath), Object.keys(SOURCE.files).sort(byPath));
  for (const [path, hash] of Object.entries(files)) {
    assert.equal(hash, SOURCE.files[path], `${path} differs from SOURCE.json: never edit vendor/ by hand, sync from the insurer repo`);
  }
  // The filter hash recomputed from scratch: the sorted "<sha256>  <path>" lines, each ending in a newline.
  const lines = Object.keys(files).sort(byPath).map((path) => `${files[path]}  ${path}`);
  assert.equal(sha(Buffer.from(`${lines.join("\n")}\n`, "utf8")), SOURCE.filter);
  assert.equal(filterHash(SOURCE.files), SOURCE.filter);
  // The copy is stored as LF, byte-identical to the source after CRLF to LF.
  for (const path of Object.keys(files)) assert.ok(!readFileSync(join(SHIELD, "vendor", path)).includes(13), `${path} has a CR`);
});

test("SOURCE.json: the fields, the file set and the licence note", () => {
  assert.deepEqual(Object.keys(SOURCE), ["source", "synced", "files", "filter", "git", "licence", "python", "note"]);
  assert.equal(SOURCE.source, "../insurer-assistant-demo/assistant");
  assert.ok(!Number.isNaN(Date.parse(SOURCE.synced)) && SOURCE.synced.endsWith("Z"));
  const paths = Object.keys(SOURCE.files);
  const need = ["__init__.py", "sensitive.py", "czech.py", "english.py", "lang/__init__.py", "lang/world_names.txt", "lang/more_first_names.txt", "lang/cs.toml", "lang/en.toml"];
  for (const name of need) assert.ok(paths.includes(`assistant/${name}`), name);
  assert.ok(paths.every((path) => /^assistant\/(?:[a-z_]+\.py|lang\/(?:__init__\.py|[a-z]+\.toml|world_names\.txt|more_first_names\.txt))$/.test(path)), paths.join(" "));
  assert.ok(Object.values(SOURCE.files).every((hash) => /^[0-9a-f]{64}$/.test(hash)));
  assert.ok(SOURCE.git && "commit" in SOURCE.git && (SOURCE.git.commit === null || /^[0-9a-f]{40,64}$/.test(SOURCE.git.commit)));
  if (SOURCE.git.commit === null) assert.ok(SOURCE.git.note);
  assert.match(SOURCE.licence, /MIT/);
  assert.equal(SOURCE.python, ">=3.11");
  // JSON house style: 2-space indent, LF, a trailing newline, no \u escapes.
  const text = readFileSync(join(SHIELD, "SOURCE.json"), "utf8");
  assert.equal(text, `${JSON.stringify(SOURCE, null, 2)}\n`);
  assert.ok(!text.includes("\\u") && !text.includes("\r"));
});

test("the insurer folder: a difference from the vendored copy is a warning here, not a failure", (t) => {
  const src = resolve(ROOT, SOURCE.source);
  let names;
  try {
    names = sourceList(src);
  } catch (err) {
    t.diagnostic(`warning: the insurer folder ${SOURCE.source} is incomplete (${err.message}); deploy.sh will stop on it`);
    return;
  }
  if (!names) {
    t.diagnostic(`no insurer folder at ${SOURCE.source}; only the vendored copy was checked`);
    return;
  }
  const source = sourceHashes(src, names);
  const differ = Object.keys({ ...source, ...SOURCE.files }).sort(byPath).filter((path) => source[path] !== SOURCE.files[path]);
  if (differ.length) {
    t.diagnostic(`warning: the insurer filter differs from the vendored copy (${differ.join(", ")}). Review it, then run ` +
      "node scripts/sync-shield.js; deploy.sh stops until the two match.");
  }
});

test("the service's command: system python with -X utf8 -B -I (the same as test_server.py starts)", () => {
  const [command, args] = shieldCommand();
  assert.equal(command, "python");
  assert.deepEqual(args, ["-X", "utf8", "-B", "-I", join(SHIELD, "server.py"), "--port", "8077"]);
});

/** sync-shield.js in a child, on a scratch repo root under test/out, with git kept out of the repo around it. */
function run(...args) {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: OUT };
  const res = spawnSync(process.execPath, [SYNC, ...args], { cwd: ROOT, env, encoding: "utf8" });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

test("sync-shield.js: copy with CRLF to LF, --check on drift, a missing source, a hand edit, a removed file", () => {
  rmSync(OUT, { recursive: true, force: true });
  const root = join(OUT, "repo");
  const src = join(OUT, "src", "assistant");
  mkdirSync(join(root, "server", "shield"), { recursive: true });
  cpSync(join(SHIELD, "vendor"), join(root, "server", "shield", "vendor"), { recursive: true });
  writeFileSync(join(root, "server", "shield", "SOURCE.json"), readFileSync(join(SHIELD, "SOURCE.json")));
  // A CRLF source (as a Windows checkout could be; the insurer's files are LF today), plus files the filter does
  // not need and bytecode.
  for (const path of Object.keys(SOURCE.files)) {
    const target = join(src, path.slice("assistant/".length));
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, readFileSync(join(SHIELD, "vendor", path), "latin1").replace(/\n/g, "\r\n"), "latin1");
  }
  writeFileSync(join(src, "__main__.py"), "print('not part of the filter')\r\n");
  mkdirSync(join(src, "__pycache__"), { recursive: true });
  writeFileSync(join(src, "__pycache__", "sensitive.cpython-314.pyc"), "x");

  // The copy as recorded, its source folder missing (SOURCE.json names ../insurer-assistant-demo/assistant): a warning.
  let res = run("--check", "--root", root);
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /warning: no source folder/);
  // The CRLF source is the same filter.
  res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 0, res.out);
  // A change in the source is drift.
  writeFileSync(join(src, "sensitive.py"), `${readFileSync(join(src, "sensitive.py"), "utf8")}# changed in the source\r\n`);
  res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 1, res.out);
  assert.match(res.out, /drift:[\s\S]*assistant\/sensitive\.py: differs between the source and vendor\//);
  // A sync copies it as LF, leaves out what the filter does not need, and records the new hashes.
  res = run("--root", root, "--from", src);
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /changed: assistant\/sensitive\.py/);
  assert.match(res.out, /warning: the source folder was not in a git repository/);
  const vendored = join(root, "server", "shield", "vendor", "assistant");
  assert.ok(readFileSync(join(vendored, "sensitive.py"), "utf8").endsWith("# changed in the source\n"));
  assert.ok(!existsSync(join(vendored, "__main__.py")) && !existsSync(join(vendored, "__pycache__")));
  const record = JSON.parse(readFileSync(join(root, "server", "shield", "SOURCE.json"), "utf8"));
  assert.equal(record.source, "../src/assistant");
  assert.deepEqual(record.git, { commit: null, note: "the source folder was not in a git repository when this copy was taken" });
  assert.equal(record.files["assistant/sensitive.py"], sha(readFileSync(join(vendored, "sensitive.py"))));
  assert.equal(record.filter, filterHash(record.files));
  assert.notEqual(record.filter, SOURCE.filter);
  // Nothing new: nothing written, so "synced" keeps the time of the real copy.
  res = run("--root", root, "--from", src);
  assert.match(res.out, /already in sync/);
  assert.equal(JSON.parse(readFileSync(join(root, "server", "shield", "SOURCE.json"), "utf8")).synced, record.synced);
  res = run("--check", "--root", root);
  assert.equal(res.status, 0, res.out);
  // A hand edit of the copy fails --check even with the source gone.
  rmSync(join(OUT, "src"), { recursive: true });
  writeFileSync(join(vendored, "czech.py"), `${readFileSync(join(vendored, "czech.py"), "utf8")}# a hand edit\n`);
  res = run("--check", "--root", root);
  assert.equal(res.status, 1, res.out);
  assert.match(res.out, /assistant\/czech\.py: differs between SOURCE\.json and vendor\//);
  rmSync(OUT, { recursive: true, force: true });
});

test("sync-shield.js: a TOML file the source dropped leaves the copy too", () => {
  rmSync(OUT, { recursive: true, force: true });
  const root = join(OUT, "repo");
  const src = join(OUT, "src");
  mkdirSync(join(root, "server", "shield"), { recursive: true });
  cpSync(join(SHIELD, "vendor", "assistant"), src, { recursive: true });
  writeFileSync(join(src, "lang", "xx.toml"), 'code = "xx"\n');
  const quiet = { log: () => {}, warn: () => {}, state: () => ({ commit: null, note: "test" }) };
  assert.equal(sync({ root, from: src, ...quiet }), 0);
  assert.ok(existsSync(join(root, "server", "shield", "vendor", "assistant", "lang", "xx.toml")));
  rmSync(join(src, "lang", "xx.toml"));
  assert.equal(sync({ root, from: src, ...quiet }), 0);
  assert.ok(!existsSync(join(root, "server", "shield", "vendor", "assistant", "lang", "xx.toml")));
  const record = JSON.parse(readFileSync(join(root, "server", "shield", "SOURCE.json"), "utf8"));
  assert.deepEqual(Object.keys(record.files), Object.keys(SOURCE.files));
  assert.equal(record.filter, SOURCE.filter); // the same files give the same filter hash
  rmSync(OUT, { recursive: true, force: true });
});

test("sync-shield.js: bytecode in the copy is drift, and a sync removes every piece of it", () => {
  rmSync(OUT, { recursive: true, force: true });
  const root = join(OUT, "repo");
  const src = join(OUT, "src");
  const vendor = join(root, "server", "shield", "vendor");
  mkdirSync(join(root, "server", "shield"), { recursive: true });
  cpSync(join(SHIELD, "vendor"), vendor, { recursive: true });
  writeFileSync(join(root, "server", "shield", "SOURCE.json"), readFileSync(join(SHIELD, "SOURCE.json")));
  cpSync(join(SHIELD, "vendor", "assistant"), src, { recursive: true });
  // Python reads both: a .pyc beside its source in __pycache__, and a sourceless one that stands in for a module.
  mkdirSync(join(vendor, "assistant", "__pycache__"));
  writeFileSync(join(vendor, "assistant", "__pycache__", "sensitive.cpython-314.pyc"), "planted");
  writeFileSync(join(vendor, "tomllib.pyc"), "planted");
  writeFileSync(join(vendor, "assistant", "lang", "extra.pyo"), "planted");
  let res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 1, res.out);
  for (const path of ["assistant/__pycache__/", "assistant/__pycache__/sensitive.cpython-314.pyc", "tomllib.pyc", "assistant/lang/extra.pyo"]) {
    assert.ok(res.out.includes(`${path}: in vendor/, not in SOURCE.json`), `${path}\n${res.out}`);
  }
  const quiet = { log: () => {}, warn: () => {}, state: () => ({ commit: null, note: "test" }) };
  assert.equal(sync({ root, from: src, ...quiet }), 0);
  assert.ok(!existsSync(join(vendor, "assistant", "__pycache__")));
  assert.ok(!existsSync(join(vendor, "tomllib.pyc")) && !existsSync(join(vendor, "assistant", "lang", "extra.pyo")));
  res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 0, res.out);
  rmSync(OUT, { recursive: true, force: true });
});

test("sync-shield.js: a link inside or on the way to vendor/ is refused, and nothing outside vendor/ is touched", () => {
  rmSync(OUT, { recursive: true, force: true });
  const root = join(OUT, "repo");
  const src = join(OUT, "src");
  const outside = join(OUT, "outside");
  const vendor = join(root, "server", "shield", "vendor");
  mkdirSync(join(root, "server", "shield"), { recursive: true });
  cpSync(join(SHIELD, "vendor"), vendor, { recursive: true });
  writeFileSync(join(root, "server", "shield", "SOURCE.json"), readFileSync(join(SHIELD, "SOURCE.json")));
  cpSync(join(SHIELD, "vendor", "assistant"), src, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "victim.txt"), "not part of the copy");
  // A junction on Windows (no special rights needed), a symbolic link elsewhere; Node reports both as links.
  const link = join(vendor, "assistant", "extra");
  symlinkSync(outside, link, "junction");
  const warned = [];
  const io = { log: () => {}, warn: (line) => warned.push(line), state: () => ({ commit: null, note: "test" }) };
  assert.equal(sync({ root, from: src, ...io }), 1);
  assert.match(warned.join("\n"), /refusing to sync[\s\S]*server\/shield\/vendor\/assistant\/extra/);
  assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "not part of the copy");
  let res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 1, res.out);
  assert.match(res.out, /links[\s\S]*server\/shield\/vendor\/assistant\/extra/);
  unlinkSync(link);
  // vendor/ itself a link to another copy (a development shortcut): a sync would write through it.
  const elsewhere = join(OUT, "elsewhere");
  cpSync(vendor, elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "assistant", "kept.py"), "# not part of the filter\n");
  rmSync(vendor, { recursive: true });
  symlinkSync(elsewhere, vendor, "junction");
  warned.length = 0;
  assert.equal(sync({ root, from: src, ...io }), 1);
  assert.match(warned.join("\n"), /server\/shield\/vendor$/m);
  assert.ok(existsSync(join(elsewhere, "assistant", "kept.py")));
  res = run("--check", "--root", root, "--from", src);
  assert.equal(res.status, 1, res.out);
  unlinkSync(vendor);
  rmSync(OUT, { recursive: true, force: true });
});

test("sync-shield.js: with commits in the source repo, untracked or changed files are refused and the commit is recorded", () => {
  rmSync(OUT, { recursive: true, force: true });
  const root = join(OUT, "repo");
  const src = join(OUT, "src");
  mkdirSync(join(root, "server", "shield"), { recursive: true });
  cpSync(join(SHIELD, "vendor", "assistant"), src, { recursive: true });
  const warned = [];
  const io = { log: () => {}, warn: (line) => warned.push(line) };
  const commit = "a".repeat(40);
  assert.equal(sync({ root, from: src, ...io, state: () => ({ commit, dirty: ["sensitive.py"] }) }), 1);
  assert.match(warned.join("\n"), /refusing to copy[\s\S]*sensitive\.py/);
  assert.ok(!existsSync(join(root, "server", "shield", "SOURCE.json")) && !existsSync(join(root, "server", "shield", "vendor")));
  assert.equal(sync({ root, from: src, ...io, state: () => ({ commit, dirty: [] }) }), 0);
  const record = JSON.parse(readFileSync(join(root, "server", "shield", "SOURCE.json"), "utf8"));
  assert.equal(record.git.commit, commit);
  rmSync(OUT, { recursive: true, force: true });
});

test("gitState: no git, no repository, no commits, and tracked, untracked and changed files", () => {
  const names = ["__init__.py", "sensitive.py", "lang/cs.toml"];
  const ok = (stdout = "") => ({ status: 0, stdout });
  const fail = { status: 128, stdout: "" };
  const runner = (answers) => (args) => answers[args[0] === "rev-parse" ? args[1] : args[0]] ?? ok();
  assert.equal(gitState("x", names, () => ({ error: new Error("ENOENT") })).note, "git was not available when this copy was taken");
  assert.deepEqual(gitState("x", names, runner({ "--show-toplevel": fail })), { commit: null, note: "the source folder was not in a git repository when this copy was taken" });
  assert.deepEqual(gitState("x", names, runner({ "--verify": fail })), { commit: null, note: "the source repo had no commits when this copy was taken" });
  const head = ok("0123456789abcdef0123456789abcdef01234567\n");
  const all = ok(names.join("\0") + "\0");
  assert.deepEqual(gitState("x", names, runner({ "--verify": head, "ls-files": all, diff: ok("") })), { commit: "0123456789abcdef0123456789abcdef01234567", dirty: [] });
  assert.deepEqual(gitState("x", names, runner({ "--verify": head, "ls-files": ok("__init__.py\0lang/cs.toml\0"), diff: ok("") })).dirty, ["sensitive.py"]);
  assert.deepEqual(gitState("x", names, runner({ "--verify": head, "ls-files": all, diff: ok("lang/cs.toml\0") })).dirty, ["lang/cs.toml"]);
});
