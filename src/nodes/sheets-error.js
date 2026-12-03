// @uses ../logic/sheets.js
// Code nodes "Upozornění (soukromý list)" and "Upozornění (veřejný list)" (NODE.sheet): the error output of a
// Google Sheets copy. The lead, its receipt and the e-mails are stored already and the run stays successful, so the
// failure is written as an alert row into odchozi_posta, the table where the error workflow leaves its alerts too.
// The error item's json is the row it tried to write: only its `error` is read, never a value of the lead.
const item = $input.first();
const config = $("Dokonči").first().json.config || {};
return [{
  json: sheetsAlert(NODE.sheet, {
    receipt: $("Zapiš účtenku").first().json,
    error: item && item.error,
    teamEmail: config.teamEmail,
    nowMs: Date.now(),
    publicDemo: config.publicDemo === true,
  }),
}];
