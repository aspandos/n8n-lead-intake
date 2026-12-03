// The layout check of a built workflow (npm run validate runs it on every built intake): what the n8n editor draws
// must not overlap. It reads no file, so the unit tests can check edited copies of a build. The geometry is the n8n
// 2.45.7 editor's own, read from its bundle (node_modules/n8n-editor-ui/dist/assets), not guessed:
// - a node is 96 x 96 px, and 32 px taller for each input or output beyond two (a Switch with 4 outputs is 160 tall);
//   its position is its top left corner, and the canvas snaps to a 16 px grid when a node is dragged;
// - the name sits under the node in a box twice the node's width, centred, at most two lines of 16 px text plus a
//   subtitle line: about 68 px below the node (LABEL);
// - handles: inputs on the left edge, outputs on the right edge, spaced at (i + 1) / (n + 1) of the node's height;
// - a wire to a node to the right is a bezier whose control points sit halfway across; a wire whose target is left of
//   its source handle (by more than 20 px) goes 40 px right, 130 px down, back left, and into the target from 40 px to
//   its left (vue-flow smooth steps, as n8n's CanvasEdge draws it).
// layoutProblems() reports: two nodes (box or name) that overlap; a sticky note that covers part of a node or its name
// (a note behind a stage must hold each of its nodes whole); two notes that overlap without one holding the other; a
// wire that runs through a node it does not connect; and a wire over a note's text (all of a note that holds no node;
// for a stage frame, the band above its first node). Given the stages (frame name -> node names), it also reports a
// node that belongs to no stage, a node outside its own stage's frame, and a frame that holds a node of another stage.
export const GRID = 16;
export const NODE = Object.freeze({ width: 96, height: 96, extraPerHandle: 32 });
export const LABEL = Object.freeze({ width: 192, height: 68 });
const STICKY = "n8n-nodes-base.stickyNote";
const TRIGGERS = /Trigger$|\.webhook$|\.formTrigger$|\.errorTrigger$|\.manualTrigger$/;
// A wire that turns back: the editor's own constants (HIT, the handle size, decides when a wire counts as backwards).
const BACK = Object.freeze({ down: 130, side: 40, hit: 20 });

export const isSticky = (node) => node.type === STICKY;

/** How many main outputs the editor draws for a node: from its type and settings, or its wiring if that uses more. */
export function outputCount(node, wf = { connections: {} }) {
  let n = 1;
  if (node.type === "n8n-nodes-base.if" || node.type === "n8n-nodes-base.filter") n = 2;
  else if (node.type === "n8n-nodes-base.switch") {
    const rules = node.parameters?.rules?.values?.length ?? 0;
    n = Math.max(1, rules + (node.parameters?.options?.fallbackOutput === "extra" ? 1 : 0));
  }
  if (node.onError === "continueErrorOutput") n += 1;
  const wired = wf.connections?.[node.name]?.main?.length ?? 0;
  return Math.max(n, wired);
}

/** How many main inputs: none for a trigger, one otherwise (no node here has more). */
export const inputCount = (node) => (TRIGGERS.test(node.type) ? 0 : 1);

/** The node's box { x1, y1, x2, y2 } as the editor draws it. */
export function nodeBox(node, wf) {
  const handles = Math.max(inputCount(node), outputCount(node, wf), 1);
  const [x, y] = node.position;
  return { x1: x, y1: y, x2: x + NODE.width, y2: y + NODE.height + Math.max(0, handles - 2) * NODE.extraPerHandle };
}

/** The area of the node's name and subtitle, under its box. */
export function labelBox(node, wf) {
  const box = nodeBox(node, wf);
  const mid = (box.x1 + box.x2) / 2;
  return { x1: mid - LABEL.width / 2, y1: box.y2, x2: mid + LABEL.width / 2, y2: box.y2 + LABEL.height };
}

/** The smallest rectangle around the node and its name. */
export function footprint(node, wf) {
  const a = nodeBox(node, wf);
  const b = labelBox(node, wf);
  return { x1: Math.min(a.x1, b.x1), y1: a.y1, x2: Math.max(a.x2, b.x2), y2: b.y2 };
}

export const noteBox = (note) => {
  const [x, y] = note.position;
  return { x1: x, y1: y, x2: x + Number(note.parameters?.width ?? 0), y2: y + Number(note.parameters?.height ?? 0) };
};

const overlaps = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
const contains = (outer, inner) => outer.x1 <= inner.x1 && outer.y1 <= inner.y1 && inner.x2 <= outer.x2 && inner.y2 <= outer.y2;

/** Where a wire leaves (output `index`) and where it arrives (the target's only input). */
function sourceHandle(node, index, wf) {
  const box = nodeBox(node, wf);
  const n = outputCount(node, wf);
  return [box.x2, box.y1 + ((box.y2 - box.y1) * (index + 1)) / (n + 1)];
}
function targetHandle(node, wf) {
  const box = nodeBox(node, wf);
  return [box.x1, (box.y1 + box.y2) / 2];
}

/** The points of one wire, as the editor draws it (curves sampled, corners square). */
export function wirePoints([sx, sy], [tx, ty]) {
  if (sx - BACK.hit > tx) {
    // Backwards: right, down, left to halfway, on left to 40 px before the target, then to its height and in.
    const midX = (sx + tx) / 2;
    const dipY = sy + BACK.down;
    return [[sx, sy], [sx + BACK.side, sy], [sx + BACK.side, dipY], [midX, dipY], [tx - BACK.side, dipY], [tx - BACK.side, ty], [tx, ty]];
  }
  const offset = (d) => (d >= 0 ? 0.5 * d : 0.25 * 25 * Math.sqrt(-d));
  const c1 = [sx + offset(tx - sx), sy];
  const c2 = [tx - offset(tx - sx), ty];
  const points = [];
  for (let i = 0; i <= 48; i++) {
    const t = i / 48;
    const u = 1 - t;
    points.push([
      u * u * u * sx + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * tx,
      u * u * u * sy + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * ty,
    ]);
  }
  return points;
}

/** Every main wire: { from, output, to, points }. */
export function wires(wf) {
  const byName = new Map(wf.nodes.filter((n) => !isSticky(n)).map((n) => [n.name, n]));
  const list = [];
  for (const [from, kinds] of Object.entries(wf.connections ?? {})) {
    const source = byName.get(from);
    if (!source) continue;
    (kinds.main ?? []).forEach((targets, output) => {
      for (const t of targets ?? []) {
        const target = byName.get(t.node);
        if (!target) continue;
        list.push({ from, output, to: t.node, points: wirePoints(sourceHandle(source, output, wf), targetHandle(target, wf)) });
      }
    });
  }
  return list;
}

/** Whether the segment p-q passes through the inside of the box (touching its edge does not count). */
function segmentHitsBox([px, py], [qx, qy], box) {
  // Liang-Barsky clipping against the open box.
  let t0 = 0;
  let t1 = 1;
  const dx = qx - px;
  const dy = qy - py;
  for (const [p, q] of [[-dx, px - box.x1], [dx, box.x2 - px], [-dy, py - box.y1], [dy, box.y2 - py]]) {
    if (p === 0) {
      if (q <= 0) return false;
    } else {
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
      if (t0 >= t1) return false;
    }
  }
  return t1 - t0 > 1e-9;
}

export function wireHitsBox(points, box) {
  for (let i = 1; i < points.length; i++) if (segmentHitsBox(points[i - 1], points[i], box)) return true;
  return false;
}

/**
 * Where a note's text sits: the whole note when it holds no node (a read-me), else the band above the first node it
 * holds, less the 16 px margin build.js leaves around a stage's nodes. A wire there would run across the words.
 */
function textBox(note, held, wf) {
  const box = noteBox(note);
  if (!held.length) return box;
  return { ...box, y2: Math.min(...held.map((n) => footprint(n, wf).y1)) - GRID };
}

/**
 * The layout problems of one workflow, one short line each. `wires: false` leaves out the wire checks (the node and
 * note checks need no knowledge of how the editor draws wires). `stages` ({ frame name: [node names] }, the intake's
 * INTAKE_STAGES in build.js) adds the stage checks: every node is listed in one stage, sits whole inside that stage's
 * frame, and no other frame holds it.
 */
export function layoutProblems(wf, { wires: checkWires = true, stages = null } = {}) {
  const problems = [];
  const nodes = wf.nodes.filter((n) => !isSticky(n));
  const notes = wf.nodes.filter(isSticky);
  // n8n tells nodes apart by name, notes included: a note named like a node would take over its wires.
  const seen = new Set();
  for (const n of wf.nodes) {
    if (seen.has(n.name)) problems.push(`two nodes or notes are named "${n.name}"`);
    seen.add(n.name);
  }
  const parts = new Map(nodes.map((n) => [n.name, [nodeBox(n, wf), labelBox(n, wf)]]));
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const [a, b] = [nodes[i], nodes[j]];
      const hit = parts.get(a.name).some((p) => parts.get(b.name).some((q) => overlaps(p, q)));
      if (hit) problems.push(`"${a.name}" and "${b.name}" overlap (node or name)`);
    }
  }
  for (const note of notes) {
    const box = noteBox(note);
    for (const n of nodes) {
      const touched = parts.get(n.name).some((p) => overlaps(box, p));
      if (touched && !contains(box, footprint(n, wf))) problems.push(`note "${note.name}" covers part of "${n.name}" (node or name): hold it whole or keep off it`);
    }
  }
  for (let i = 0; i < notes.length; i++) {
    for (let j = i + 1; j < notes.length; j++) {
      const [a, b] = [noteBox(notes[i]), noteBox(notes[j])];
      if (overlaps(a, b) && !contains(a, b) && !contains(b, a)) problems.push(`notes "${notes[i].name}" and "${notes[j].name}" overlap without one holding the other`);
    }
  }
  if (stages) {
    const frames = notes.filter((n) => Object.hasOwn(stages, n.name));
    const stageOf = new Map(Object.entries(stages).flatMap(([frame, members]) => members.map((m) => [m, frame])));
    // A stage with no frame at all (a canvas from before the frames) is one line, not one per node.
    const missing = new Set();
    for (const n of nodes) {
      const box = footprint(n, wf);
      const own = stageOf.get(n.name);
      const holders = frames.filter((f) => contains(noteBox(f), box)).map((f) => f.name);
      if (!own) problems.push(`"${n.name}" belongs to no stage`);
      else if (!frames.some((f) => f.name === own)) missing.add(own);
      else if (!holders.includes(own)) problems.push(`"${n.name}" is not inside the frame of its stage, "${own}"`);
      for (const h of holders) if (h !== own) problems.push(`the frame "${h}" holds "${n.name}", a node of another stage`);
    }
    for (const m of missing) problems.push(`the stage "${m}" has no frame`);
  }
  if (checkWires) {
    const boxes = nodes.map((n) => [n.name, nodeBox(n, wf)]);
    const texts = notes.map((note) => [note.name, textBox(note, nodes.filter((n) => contains(noteBox(note), footprint(n, wf))), wf)]);
    for (const w of wires(wf)) {
      for (const [name, box] of boxes) {
        if (name === w.from || name === w.to) continue;
        if (wireHitsBox(w.points, box)) problems.push(`the wire "${w.from}" (output ${w.output}) -> "${w.to}" runs through "${name}"`);
      }
      for (const [name, box] of texts) {
        if (box.y2 > box.y1 && wireHitsBox(w.points, box)) problems.push(`the wire "${w.from}" (output ${w.output}) -> "${w.to}" runs over the text of note "${name}"`);
      }
    }
  }
  return problems;
}

/**
 * The intake's layout findings for npm run validate: { failures, notes }. The live public copy (server/workflows/,
 * `live`) keeps the canvas it was deployed with; while that canvas predates the stage frames (it has no frame of the
 * first stage), its findings are only notes. Every other build, and the live copy once deploy.sh rebuilds it, fails on
 * them, the stage checks included.
 */
export function intakeLayoutFindings(wf, { stages, live = false }) {
  const first = Object.keys(stages)[0];
  const old = live && !wf.nodes.some((n) => isSticky(n) && n.name === first);
  const found = layoutProblems(wf, old ? {} : { stages }).map((p) => `layout: ${p}`);
  return old ? { failures: [], notes: found } : { failures: found, notes: [] };
}
