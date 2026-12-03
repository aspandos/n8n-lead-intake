// @uses ../logic/pipeline.js
// @uses ../logic/shield.js
// Code node "Dokonči": the triage (AI, or the rules when the AI step was off or failed), the row and both e-mails,
// plus where the lead goes next: test (answer the webhook), or the store the settings pick (local Data Tables or
// Google Sheets). Spam is stored too, marked "spam", and its outbox is empty, so no e-mail goes out.
// "Limit AI" carries the lead on with the daily-cap flag when the cap was checked.
// With the personal-data filter (NODE.shield) the AI result comes from "Výsledek vrácení" (Claude answered, the
// details are back), else from "Vyhodnoť AI" (Claude failed), else from "Výsledek skrytí" (the filter failed, nothing
// went to Claude); the filter's flags join the lead's, and `shield` says what the filter did, with no value or text.
// The filter nodes are named only behind NODE.shield: a build without them must never reference them.
const lead = $("Limit AI").isExecuted ? $("Limit AI").first().json : $("Výsledek ARES").first().json;
const hidden = NODE.shield && $("Výsledek skrytí").isExecuted ? $("Výsledek skrytí").first().json : null;
const restored = NODE.shield && $("Výsledek vrácení").isExecuted ? $("Výsledek vrácení").first().json : null;
const ai = restored ? restored.aiResult : $("Vyhodnoť AI").isExecuted ? $("Vyhodnoť AI").last().json.aiResult : hidden ? hidden.ai : null;
const c = lead.config;
const done = finishLead({ lead: lead.lead, flags: [...lead.flags, ...(restored ? restored.restore.flags : [])], ares: lead.ares, ai }, {
  company: c.company,
  teamEmail: c.teamEmail,
  hidePersons: c.publicDemo === true,
});
const route = lead.mode === "test" ? "test" : c.output === "google" ? "google" : "local";
const shield = NODE.shield ? { shield: shieldSummary(hidden && hidden.shield, restored && restored.restore) } : {};
return [{ json: { mode: lead.mode, route, output: c.output, config: c, ...done, ...shield } }];
