import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../scripts/env.js";
import { footprint, GRID, intakeLayoutFindings, isSticky, labelBox, layoutProblems, nodeBox, outputCount, wirePoints, wires } from "../../scripts/check-layout.js";
import { INTAKE_STAGES } from "../../scripts/build.js";

// The intake's canvas (scripts/check-layout.js): what the n8n editor draws must not overlap, and each stage's note
// frames its nodes. The built variants first, then small hand-made workflows for each rule.
const OUT = "test/out/unit-layout";
const build = (...args) => execFileSync(process.execPath, [join(ROOT, "scripts", "build.js"), ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const VARIANTS = {
  local: [],
  test: ["--test"],
  "test-no-ai": ["--test", "--no-ai"],
  public: ["--public"],
  "public-shield-local": ["--public", "--shield-local"],
};
const built = {};
rmSync(join(ROOT, OUT), { recursive: true, force: true });
for (const [name, flags] of Object.entries(VARIANTS)) {
  build(...flags, "--out", `${OUT}/${name}`);
  built[name] = JSON.parse(readFileSync(join(ROOT, OUT, name, "1-prijem.json"), "utf8"));
}

const node = (name, type, position, extra = {}) => ({ name, type, typeVersion: 1, position, parameters: {}, ...extra });
const code = (name, position) => node(name, "n8n-nodes-base.code", position);
const note = (name, position, width, height) => node(name, "n8n-nodes-base.stickyNote", position, { parameters: { content: "## x", width, height, color: 7 } });
const flow = (nodes, links = []) => {
  const connections = {};
  for (const [from, to, output = 0] of links) {
    const outs = (connections[from] ??= { main: [] }).main;
    while (outs.length <= output) outs.push([]);
    outs[output].push({ node: to, type: "main", index: 0 });
  }
  return { nodes, connections };
};

test("every built intake: no overlap, no wire through a node or a note's text, each node in its own stage's frame", () => {
  for (const [name, wf] of Object.entries(built)) assert.deepEqual(layoutProblems(wf, { stages: INTAKE_STAGES }), [], name);
});

test("INTAKE_STAGES lists each node once, and every built node has a stage", () => {
  const listed = Object.values(INTAKE_STAGES).flat();
  assert.equal(new Set(listed).size, listed.length);
  for (const [name, wf] of Object.entries(built)) {
    for (const n of wf.nodes.filter((n) => !isSticky(n))) assert.ok(listed.includes(n.name), `${name} ${n.name}`);
  }
});

test("every built intake: nodes on the 16 px grid, each node in exactly one stage frame, notes named apart", () => {
  for (const [name, wf] of Object.entries(built)) {
    const nodes = wf.nodes.filter((n) => !isSticky(n));
    const notes = wf.nodes.filter(isSticky);
    for (const n of nodes) assert.ok(n.position.every((v) => v % GRID === 0), `${name} ${n.name} ${n.position}`);
    // A frame is a grey stage note or the gold google output; the read-me and the filter's note hold no node.
    const frames = notes.filter((n) => n.name.startsWith("Popis (")).map((n) => ({ name: n.name, x1: n.position[0], y1: n.position[1], x2: n.position[0] + n.parameters.width, y2: n.position[1] + n.parameters.height }));
    for (const n of nodes) {
      const b = footprint(n, wf);
      const holders = frames.filter((f) => f.x1 <= b.x1 && f.y1 <= b.y1 && b.x2 <= f.x2 && b.y2 <= f.y2).map((f) => f.name);
      assert.equal(holders.length, 1, `${name} ${n.name}: ${holders.join(", ")}`);
    }
    // The public build's result page sits in the e-mails' frame, so it has no frame of its own.
    const expected = ["Popis", "Popis (příjem)", "Popis (limit AI)", "Popis (AI)", "Popis (rozcestí)", "Popis (uložení)", "Popis (e-maily)", "Popis (Sheets)", "Popis (výstup google)"];
    if (!name.startsWith("public")) expected.push("Popis (Salesforce)");
    if (name !== "public") expected.push("Filtr osobních údajů", "Popis (filtr selhal)");
    assert.deepEqual(notes.map((n) => n.name).sort(), expected.sort(), name);
    // The google output's frame is the one gold note, and it explains the three red marks.
    const google = notes.find((n) => n.name === "Popis (výstup google)");
    assert.equal(google.parameters.color, 2);
    for (const marked of ["Zapiš do Google Sheets", "Souhrn týmu", "Potvrzení zákazníkovi"]) assert.ok(google.parameters.content.includes(marked), marked);
    assert.deepEqual(notes.filter((n) => n.parameters.color === 2).map((n) => n.name), ["Popis (výstup google)"]);
    // Plain Czech in the notes: no em or en dash.
    for (const n of notes) assert.ok(!/[–—]/.test(n.parameters.content), `${name} ${n.name}`);
  }
});

test("time saved: a fixed 5 minutes per run, except in the test build, whose lead-test runs would count", () => {
  for (const [name, wf] of Object.entries(built)) {
    if (name.startsWith("test")) {
      assert.ok(!("timeSavedMode" in wf.settings) && !("timeSavedPerExecution" in wf.settings), name);
      continue;
    }
    assert.equal(wf.settings.timeSavedMode, "fixed", name);
    assert.equal(wf.settings.timeSavedPerExecution, 5, name);
  }
});

test("node size: 96 x 96, taller by 32 px per output beyond two; names sit under the node", () => {
  const sw = node("S", "n8n-nodes-base.switch", [0, 0], { parameters: { rules: { values: [{}, {}, {}, {}] } } });
  assert.equal(outputCount(sw), 4);
  assert.deepEqual(nodeBox(sw, flow([sw])), { x1: 0, y1: 0, x2: 96, y2: 160 });
  const copy = node("C", "n8n-nodes-base.googleSheets", [0, 0], { onError: "continueErrorOutput" });
  assert.equal(outputCount(copy), 2);
  const iff = node("I", "n8n-nodes-base.if", [32, 64]);
  assert.deepEqual(nodeBox(iff, flow([iff])), { x1: 32, y1: 64, x2: 128, y2: 160 });
  assert.deepEqual(labelBox(iff, flow([iff])), { x1: -16, y1: 160, x2: 176, y2: 228 });
});

test("a good hand-made layout has no problems", () => {
  // Two stage frames as build.js sizes them: 16 px around the nodes and their names, a 96 px header above.
  const wf = flow([
    note("Popis (a)", [-64, -112], 704, 292),
    code("A", [0, 0]),
    code("B", [240, 0]),
    code("C", [480, 0]),
    note("Popis (b)", [656, -112], 224, 292),
    code("D", [720, 0]),
  ], [["A", "B"], ["B", "C"], ["C", "D"]]);
  assert.deepEqual(layoutProblems(wf), []);
});

test("bad layouts: overlapping nodes or names, a note over part of a node, notes half over each other", () => {
  assert.deepEqual(layoutProblems(flow([code("A", [0, 0]), code("B", [48, 48])])), ['"A" and "B" overlap (node or name)']);
  // 160 px apart: the boxes are clear, but the two 192 px names under them are not.
  assert.deepEqual(layoutProblems(flow([code("A", [0, 0]), code("B", [160, 0])])), ['"A" and "B" overlap (node or name)']);
  assert.deepEqual(layoutProblems(flow([code("A", [0, 0]), code("B", [192, 0])])), []);
  // A note that ends inside a node's name.
  assert.deepEqual(layoutProblems(flow([note("N", [-64, -112], 300, 240), code("A", [0, 0])])), ['note "N" covers part of "A" (node or name): hold it whole or keep off it']);
  assert.deepEqual(layoutProblems(flow([note("N", [-64, -112], 300, 300), code("A", [0, 0])])), []);
  assert.deepEqual(layoutProblems(flow([note("N", [400, 0], 300, 300), code("A", [0, 0])])), []);
  // A stage note that reaches into the next stage's node.
  const reach = layoutProblems(flow([note("Popis (a)", [-64, -112], 400, 360), code("A", [0, 0]), code("B", [240, 0])]));
  assert.deepEqual(reach, ['note "Popis (a)" covers part of "B" (node or name): hold it whole or keep off it']);
  assert.deepEqual(layoutProblems(flow([note("N", [0, 0], 300, 300), note("M", [200, 200], 300, 300)])), ['notes "N" and "M" overlap without one holding the other']);
  assert.deepEqual(layoutProblems(flow([note("N", [0, 0], 600, 600), note("M", [200, 200], 300, 300)])), []);
});

test("bad layouts: a wire through a node it does not connect, two nodes or notes with one name", () => {
  const through = flow([code("A", [0, 0]), code("B", [240, 0]), code("C", [480, 0])], [["A", "C"]]);
  assert.deepEqual(layoutProblems(through), ['the wire "A" (output 0) -> "C" runs through "B"']);
  assert.deepEqual(layoutProblems(through, { wires: false }), []);
  const below = flow([code("A", [0, 0]), code("B", [240, 192]), code("C", [480, 0])], [["A", "C"]]);
  assert.deepEqual(layoutProblems(below), []);
  // A note named like a node would take over its wires in n8n.
  const twin = flow([code("A", [0, 0]), note("A", [0, 400], 100, 100)]);
  assert.deepEqual(layoutProblems(twin), ['two nodes or notes are named "A"']);
});

test("bad layouts: a wire over a note's text (a stage frame's band above its first node, or a whole read-me)", () => {
  // A frame around B (16 px margin, 96 px of text above it); A's wire climbs past it to C, top right.
  const frame = () => note("Popis (b)", [176, 144], 224, 292);
  const climb = flow([frame(), code("A", [0, 192]), code("B", [240, 256]), code("C", [480, 0])], [["A", "C"]]);
  assert.deepEqual(layoutProblems(climb), ['the wire "A" (output 0) -> "C" runs over the text of note "Popis (b)"']);
  assert.deepEqual(layoutProblems(climb, { wires: false }), []);
  // The same frame entered from the side at its node's height: under the text, so fine.
  assert.deepEqual(layoutProblems(flow([frame(), code("A", [0, 256]), code("B", [240, 256])], [["A", "B"]])), []);
  // A read-me holds no node, so all of it is text.
  const readme = flow([code("A", [400, 0]), note("Popis", [600, 0], 200, 100), code("E", [900, 0])], [["A", "E"]]);
  assert.deepEqual(layoutProblems(readme), ['the wire "A" (output 0) -> "E" runs over the text of note "Popis"']);
});

test("bad layouts: with the stages, a node outside its own stage's frame or in another stage's frame", () => {
  const wf = flow([
    note("Popis (a)", [-64, -112], 704, 292),
    code("A", [0, 0]),
    code("B", [240, 0]),
    code("C", [480, 0]),
    note("Popis (b)", [656, -112], 224, 292),
    code("D", [720, 0]),
  ], [["A", "B"], ["B", "C"], ["C", "D"]]);
  assert.deepEqual(layoutProblems(wf, { stages: { "Popis (a)": ["A", "B", "C"], "Popis (b)": ["D"] } }), []);
  // C listed under (b) but placed in (a): only the stages can tell.
  assert.deepEqual(layoutProblems(wf, { stages: { "Popis (a)": ["A", "B"], "Popis (b)": ["C", "D"] } }), [
    '"C" is not inside the frame of its stage, "Popis (b)"',
    'the frame "Popis (a)" holds "C", a node of another stage',
  ]);
  assert.deepEqual(layoutProblems(wf, { stages: { "Popis (a)": ["A", "B", "C"] } }), ['"D" belongs to no stage']);
  const noFrame = { ...wf, nodes: wf.nodes.filter((n) => n.name !== "Popis (b)") };
  assert.deepEqual(layoutProblems(noFrame, { stages: { "Popis (a)": ["A", "B", "C"], "Popis (b)": ["D"] } }), ['the stage "Popis (b)" has no frame']);
  // The review's case on a real build: Zahodit (rozcestí) moved whole into the empty middle of the AI cap's frame.
  const moved = structuredClone(built.local);
  moved.nodes.find((n) => n.name === "Zahodit").position = [2400, 160];
  assert.deepEqual(layoutProblems(moved, { wires: false }), []);
  assert.deepEqual(layoutProblems(moved, { wires: false, stages: INTAKE_STAGES }), [
    '"Zahodit" is not inside the frame of its stage, "Popis (rozcestí)"',
    'the frame "Popis (limit AI)" holds "Zahodit", a node of another stage',
  ]);
});

test("validate's layout findings: notes only for a live copy that predates the stage frames, failures otherwise", () => {
  const stages = INTAKE_STAGES;
  assert.deepEqual(intakeLayoutFindings(built.public, { stages, live: true }), { failures: [], notes: [] });
  // A layout fault (E-maily dropped onto Ulož odchozí poštu) in a live copy built with the frames fails the run.
  const broken = structuredClone(built.public);
  const outbox = broken.nodes.find((n) => n.name === "Ulož odchozí poštu").position;
  broken.nodes.find((n) => n.name === "E-maily").position = [outbox[0] - 48, outbox[1]];
  const live = intakeLayoutFindings(broken, { stages, live: true });
  assert.ok(live.failures.includes('layout: "E-maily" and "Ulož odchozí poštu" overlap (node or name)'), live.failures.join("\n"));
  assert.deepEqual(live.notes, []);
  // The same fault on the older canvas (only the read-me, no stage frames): notes in the live copy, failures elsewhere.
  const old = { ...broken, nodes: broken.nodes.filter((n) => !isSticky(n) || n.name === "Popis") };
  const oldLive = intakeLayoutFindings(old, { stages, live: true });
  assert.deepEqual(oldLive.failures, []);
  assert.ok(oldLive.notes.includes('layout: "E-maily" and "Ulož odchozí poštu" overlap (node or name)'), oldLive.notes.join("\n"));
  assert.ok(intakeLayoutFindings(old, { stages, live: false }).failures.length > 0);
});

test("wires as the editor draws them: a curve forwards, a step under the source backwards", () => {
  const forward = wirePoints([96, 48], [240, 48]);
  assert.deepEqual(forward[0], [96, 48]);
  assert.deepEqual(forward.at(-1), [240, 48]);
  assert.ok(forward.every(([, y]) => Math.abs(y - 48) < 1e-9));
  assert.deepEqual(wirePoints([500, 100], [100, 100]), [[500, 100], [540, 100], [540, 230], [300, 230], [60, 230], [60, 100], [100, 100]]);
  // A wire back to a node under its source: the step goes 130 px below the source, through anything in the way.
  const loop = flow([code("W", [0, 96]), code("A", [240, 0]), code("B", [480, 0]), code("X", [240, 176])], [["W", "A"], ["A", "B"], ["B", "W"]]);
  assert.deepEqual(wires(loop).map((w) => `${w.from}>${w.to}`), ["W>A", "A>B", "B>W"]);
  assert.deepEqual(layoutProblems(loop), ['the wire "B" (output 0) -> "W" runs through "X"']);
});
