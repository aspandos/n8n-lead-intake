// @uses ../logic/sheets.js
// Code nodes "Hlášení (soukromý list)" and "Hlášení (veřejný list)" (NODE.sheet), in the public demo's clean-up. They
// run after the deletions, on the same rows the read node returned: rows whose time cannot be read were kept, and
// this node says so by failing the run (the error workflow then alerts the team with the row numbers; the clean-up
// keeps no run data). Nothing to report: no output.
const plan = cleanupPlan($input.all(), { sheet: NODE.sheet, nowMs: Date.now() });
const problem = cleanupProblem(plan);
if (problem) throw new Error(problem);
return [];
