// @uses ../logic/claude.js
// @uses ../logic/shield.js
// Code node "Připrav AI". With the personal-data filter (NODE.shield, local and test builds): only the hide request
// for "Skryj osobní údaje", so the message goes to the filter and nothing goes to Claude from here; "Výsledek
// skrytí" builds the Claude request from the hidden text. Without it (the public build today): the Messages API
// request for the HTTP node "Claude" (body and headers; the key is added by the n8n credential). serverFallback:
// false leaves out the server-side fallback, which Haiku does not offer.
const lead = $json;
if (NODE.shield) return [{ json: { hideRequest: hideRequest(lead.lead.message) } }];
const model = lead.config.model || "claude-opus-5-5";
const fallbacks = lead.config.serverFallback !== false;
return [{
  json: {
    anthropicRequest: claudeRequest(lead.lead, lead.ares, { model, fallbacks, system: triageSystem({ shield: false }) }),
    anthropicHeaders: claudeHeaders({ fallbacks }),
    fallbacks,
  },
}];
