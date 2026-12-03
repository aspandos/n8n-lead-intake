// @uses ../logic/sheets.js
// Code nodes "Řádek (soukromý list)" and "Řádek (veřejný list)" (NODE.sheet: "private" or "public"): the row the
// Google Sheets copy appends for the lead just stored. They run only behind the gates "Soukromý list?" and
// "Veřejný list?", after the e-mails (and, in the public build, after the visitor's result page). The public row is
// built from the stored receipt alone.
const done = $("Dokonči").first().json;
const receipt = $("Zapiš účtenku").first().json;
return [{ json: sheetRowFor(NODE.sheet, done, receipt) }];
