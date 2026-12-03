// @uses ../logic/report.js
// Code node "Sestav přehled": all stored leads and receipts in, one overview out. The test webhook can pass its own
// rows, receipts and time ({"rows": [...], "receipts": [...], "now": "..."}); otherwise the leads come from the read
// node that ran (Data Table or Google Sheets), the receipts from "Načti účtenky" (always the Data Table) and the time
// is now.
const cfg = $("Nastavení").first().json;
// Test mode follows the trigger that fired; a body that is not an object counts as an empty one.
const test = $("Test (JSON)").isExecuted ? (cfg.body !== null && typeof cfg.body === "object" ? cfg.body : {}) : null;
const read = ["Načti poptávky", "Načti z Google Sheets"].find((name) => $(name).isExecuted);
const stored = read ? $(read).all().map((i) => i.json).filter((r) => r && (r.prijato || r["Přijato"])) : [];
const rows = test ? (Array.isArray(test.rows) ? test.rows : []) : stored;
const receipts = test
  ? (Array.isArray(test.receipts) ? test.receipts : [])
  : $("Načti účtenky").isExecuted ? $("Načti účtenky").all().map((i) => i.json) : [];
const now = (test && test.now) || new Date().toISOString();
const report = morningReport(rows, now, receipts);
const c = cfg.config || {};
return [{
  json: {
    mode: test ? "test" : "live",
    route: test ? "test" : c.output === "google" ? "google" : "local",
    config: c,
    report,
    outbox: { prijato: now, druh: "přehled", komu: c.teamEmail || "", predmet: report.subject, text: report.text },
  },
}];
