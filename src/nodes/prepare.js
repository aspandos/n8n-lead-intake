// @uses ../logic/normalize.js
// Code node "Připrav poptávku": one lead from the form or from the test webhook, cleaned and checked.
// Runs once for all items; each execution carries one lead.
const input = $input.first().json;
const config = input.config || {};
// Test mode follows the trigger that fired, not the body's shape: a text body on the test webhook is still a test.
const isTest = $("Test (JSON)").isExecuted;
const body = input.body !== null && typeof input.body === "object" && !Array.isArray(input.body) ? input.body : {};
const src = isTest ? body : input;
// The form's keys are its field labels. The public demo's form has no name or e-mail field.
const raw = isTest ? src : {
  name: src["Jméno a příjmení"],
  email: src["E-mail"],
  ico: src["IČO"],
  message: src["Zpráva"],
  consent: src["Souhlas"],
};
const receivedAt = (isTest && src.receivedAt) || src.submittedAt || new Date().toISOString();
const result = normalizeLead(raw, receivedAt, { contact: config.publicDemo !== true });
const mode = isTest ? "test" : "live";
// A test request uses the AI step only when it asks for it ({"ai": true}), so a test call is never billed by accident.
// The daily cap (config.aiDailyCap) is checked later, just before the AI step ("Limit AI").
const useAi = config.aiEnabled === true && (!isTest || src.ai === true) && result.errors.length === 0;
return [{
  json: {
    mode,
    config,
    useAi,
    ...result,
    route: result.errors.length ? (isTest ? "test" : "rejected") : "",
    rejected: result.errors.length > 0,
  },
}];
