// @uses ../logic/receipt.js
// Code node "Účtenka" (and "Účtenka (Sheets)"): the decision receipt of the lead just stored, as one row for the
// Data Table uctenky ("Zapiš účtenku" inserts it, and n8n adds the number id and the UTC time createdAt). Receipts
// always go to the n8n Data Table, whichever store holds the leads. The versions come from the build.
const done = $("Dokonči").first().json;
return [{ json: receiptRow(done, done.config && done.config.versions) }];
