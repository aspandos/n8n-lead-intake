// @uses ../logic/salesforce.js
// Code node "Upozornění (Salesforce)": the error output of "Vytvoř lead v Salesforce". The lead, its receipt and the
// e-mails are stored already and the run stays successful, so the failure is written as an alert row into
// odchozi_posta, the table where the error workflow leaves its alerts too. n8n merges the Lead the node tried to write
// into the error item's json: only the error, its errorCode and its httpCode are read, never a value of the lead.
const item = $input.first();
const config = $("Dokonči").first().json.config || {};
return [{
  json: salesforceAlert({
    receipt: $("Zapiš účtenku").first().json,
    error: item && item.error,
    json: item && item.json,
    teamEmail: config.teamEmail,
    nowMs: Date.now(),
  }),
}];
