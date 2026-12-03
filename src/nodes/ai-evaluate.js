// @uses ../logic/claude.js
// @uses ../logic/shield.js
// Code node "Vyhodnoť AI": reads the answer of "Claude" and decides whether to try again (429, 5xx, network: at most
// two retries, honouring retry-after) or to go on with the result. $runIndex counts this node's runs in the
// execution, so it is the attempt number; the request just sent is the latest output of "Počkej" (a retry) or the
// first request ("Výsledek skrytí" with the personal-data filter, "Připrav AI" without it).
// A retry reuses that exact first request, dropping only the server-side fallback (its field and the beta header)
// when the API refused the beta: it is never rebuilt from the lead, so a retry sends the same hidden text and the
// same system prompt as the first try, the one the receipt names. With the filter, a good answer also gets the
// restore request for "Vrať údaje".
const res = $input.first().json;
const first = NODE.shield ? $("Výsledek skrytí").first().json : $("Připrav AI").first().json;
const sent = $("Počkej").isExecuted ? $("Počkej").last().json : first;
const fallbacks = sent.fallbacks !== false;
const result = parseClaudeResponse({
  statusCode: res.statusCode,
  body: res.body,
  headers: res.headers,
  error: res.error ? (res.error.message || String(res.error)) : undefined,
});
const step = nextStep(result, $runIndex, { fallbacks });
const next = step.retry ? step.fallbacks : fallbacks;
const anthropicRequest = {};
for (const key of Object.keys(first.anthropicRequest)) if (next || key !== "fallbacks") anthropicRequest[key] = first.anthropicRequest[key];
const anthropicHeaders = {};
for (const key of Object.keys(first.anthropicHeaders)) if (next || key !== "anthropic-beta") anthropicHeaders[key] = first.anthropicHeaders[key];
return [{
  json: {
    retry: !!step.retry,
    waitSeconds: step.waitSeconds || 0,
    attempt: $runIndex + 1,
    fallbacks: next,
    anthropicRequest,
    anthropicHeaders,
    aiResult: result,
    ...(NODE.shield && result.ok ? { restoreRequest: restoreRequest(first.shield, result.triage) } : {}),
  },
}];
