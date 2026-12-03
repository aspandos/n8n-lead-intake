// @uses ../logic/claude.js
// @uses ../logic/shield.js
// Code node "Výsledek skrytí" (builds with the personal-data filter only): checks the answer of "Skryj osobní údaje"
// (full response, or its error item after two tries) and builds the Messages API request from the hidden text and
// the public ARES line only; the lead's name, e-mail and raw message stay out of this item. Any failure (no answer,
// another status, a wrong shape, another filter version, a detail still in the text) sends nothing to Claude:
// "Skryto?" goes to "Dokonči" with ai_fallback: filter_down: <code>, and the rules sort the lead. "Vyhodnoť AI"
// reuses this exact request for every retry.
const res = $input.first().json;
const sent = $("Připrav AI").first().json.hideRequest;
const lead = $("Výsledek ARES").first().json;
const c = lead.config;
const hidden = checkHidden(
  { statusCode: res.statusCode, body: res.body, headers: res.headers, error: res.error ? (res.error.message || String(res.error)) : undefined },
  { lang: sent.lang, filter: c.versions && c.versions.filter },
);
if (!hidden.ok) {
  return [{
    json: {
      ok: false,
      ai: { ok: false, reason: `filter_down: ${hidden.code}` },
      shield: { lang: sent.lang, held: {}, kinds: [], count: 0, code: hidden.code },
    },
  }];
}
const model = c.model || "claude-opus-5-5";
const fallbacks = c.serverFallback !== false;
return [{
  json: {
    ok: true,
    anthropicRequest: claudeRequest({ message: hidden.text }, lead.ares, { model, fallbacks, system: triageSystem({ shield: true }) }),
    anthropicHeaders: claudeHeaders({ fallbacks }),
    fallbacks,
    shield: { lang: sent.lang, held: hidden.held, kinds: hidden.kinds, count: hidden.count, code: "" },
  },
}];
