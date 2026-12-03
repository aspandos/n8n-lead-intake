// @uses ../logic/sheets.js
// Code nodes "Staré řádky (soukromý list)" and "Staré řádky (veřejný list)" (NODE.sheet), in the public demo's
// clean-up: from the rows the read node returned, the runs of rows older than 168 hours, bottom first, as one item
// each for the delete node (start = first row number, count). No item when nothing is old.
const plan = cleanupPlan($input.all(), { sheet: NODE.sheet, nowMs: Date.now() });
return plan.ranges.map((range) => ({ json: range }));
