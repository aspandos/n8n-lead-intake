// @uses ../logic/salesforce.js
// Code node "Lead pro Salesforce": the Lead the Salesforce node creates for the lead just stored (no name, e-mail,
// message text or summary). It runs only behind the gate "Salesforce?", after the e-mails and the Google Sheets copies.
const done = $("Dokonči").first().json;
const receipt = $("Zapiš účtenku").first().json;
return [{ json: salesforceLead(done, receipt) }];
