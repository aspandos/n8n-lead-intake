// @uses ../logic/seal.js
// Code node "Zapečeť den": the day's receipts sorted, chained and summed up in the day file (sealDay), as the answer
// for "Odpověď". The rows come from "Účtenky dne" (days D - 1 and D), or from the test webhook's "rows".
const req = $("Zkontroluj den").first().json;
const rows = $("Účtenky dne").isExecuted ? $input.all().map((item) => item.json) : req.rows || [];
return [{ json: sealDay({ date: req.date, prevRoot: req.prevRoot, rows }) }];
