import { normalizeLead } from "./normalize.js";
import { parseAres } from "./ares.js";
import { ruleTriage } from "./triage-rules.js";
import { claudeRequest, parseClaudeResponse, triageSystem } from "./claude.js";
import { customerEmail, teamEmail, sheetRow, tableRow } from "./emails.js";
import { checkHidden, checkRestored, hideRequest, restoreRequest, shieldSummary } from "./shield.js";

// The intake for one lead. The n8n workflow runs the same steps node by node (normalize, ARES, the personal-data
// filter, Claude, the restore, then finishLead in one Code node); processLead chains them with the network calls
// passed in, so the tests can run every sample lead offline.

/**
 * Everything after the network calls: flags, the triage (AI or rules), the row (plain keys for the Data Table,
 * Czech headers for the sheet) and both e-mails. `outbox` holds the e-mails as rows for local mode.
 * `hidePersons` (the public demo) stores a sole trader as "podnikající fyzická osoba", without the name and seat
 * that ARES returns for them: the demo keeps no one's personal data it does not need.
 */
export function finishLead({ lead, flags = [], ares: aresIn, ai }, { company = "Demo s.r.o.", teamEmail: teamTo = "", hidePersons = false } = {}) {
  const ares = hidePersons && aresIn.person ? { ...aresIn, firm: "podnikající fyzická osoba", seat: "" } : aresIn;
  const allFlags = [...flags];
  if (ares.status === "closed") allFlags.push("firm_closed");
  if (ares.liquidation) allFlags.push("firm_in_liquidation");
  if (ares.status === "not_found") allFlags.push("ico_not_in_ares");
  if (ares.status === "error") allFlags.push("ares_error");
  const aiResult = ai || { ok: false, reason: "ai_off" };
  const triage = aiResult.ok ? aiResult.triage : ruleTriage(lead, ares);
  const source = aiResult.ok ? "ai" : "rules";
  if (!aiResult.ok && aiResult.reason !== "ai_off") allFlags.push(`ai_fallback: ${aiResult.reason}`);
  if (aiResult.ok && aiResult.fallbackRan) allFlags.push("ai_fallback_model");
  if (aiResult.ok && aiResult.draftCleaned) allFlags.push("draft_links_removed");
  const spam = triage.category === "spam";
  // The public demo's form asks for no e-mail, so there is no one to confirm to; the team still gets its summary.
  // Nor is an address that is not a valid e-mail confirmed to (flag email_invalid): the team sees it and follows up.
  const customer = spam || !lead.email || flags.includes("email_invalid") ? null : customerEmail(lead, triage.language, company);
  const team = spam ? null : teamEmail(lead, ares, triage, { source, model: aiResult.model, flags: allFlags });
  const outbox = spam ? [] : [
    customer && { prijato: lead.receivedAt, druh: "zákazník", komu: customer.to, predmet: customer.subject, text: customer.text },
    { prijato: lead.receivedAt, druh: "tým", komu: teamTo, predmet: team.subject, text: team.text },
  ].filter(Boolean);
  return {
    rejected: false,
    errors: [],
    flags: allFlags,
    lead,
    ares,
    triage,
    source,
    ai: {
      ok: !!aiResult.ok,
      reason: aiResult.reason || "",
      model: aiResult.model || "",
      fallbackRan: !!aiResult.fallbackRan,
      usage: aiResult.usage || null,
      requestId: aiResult.requestId || "",
    },
    row: tableRow(lead, ares, triage, source),
    sheetRow: sheetRow(lead, ares, triage, source),
    customer,
    team,
    outbox,
  };
}

/**
 * lookupAres(ico) -> { statusCode, body } | { error }; askClaude(lead, ares, request) -> HTTP result, or leave it out
 * (AI off). `request` is the Messages API body the workflow would send (model and fallbacks from the options).
 * With `shield` ({ hide(request), restore(request) }, each -> an HTTP result like the HTTP nodes' full response, or
 * { error }) the chain runs the personal-data filter as the workflow with the filter does: askClaude then gets
 * { message: <hidden text> } and a request built from it with the filter's prompt, a failed hide sends nothing to
 * Claude (ai_fallback: filter_down: <code>), and the result gets the filter's flags and `shield`, the summary of what
 * the filter did. `filter` is the build's filter hash (server/shield/SOURCE.json); without it every hide fails as
 * "version". Retries are the workflow's own and are not run here.
 * Returns { rejected: true, errors } for leads that cannot be processed, otherwise finishLead's result.
 */
export async function processLead(raw, { receivedAt, lookupAres, askClaude, shield, filter, model = "claude-opus-5-5", fallbacks = true, company, teamEmail } = {}) {
  const { lead, errors, flags, aresNeeded } = normalizeLead(raw, receivedAt);
  if (errors.length) return { rejected: true, errors, flags, lead };
  const ares = parseAres(aresNeeded ? await lookupAres(lead.ico) : lead.ico ? { invalid: true } : { skipped: true });
  if (!shield) {
    const ai = askClaude ? parseClaudeResponse(await askClaude(lead, ares, claudeRequest(lead, ares, { model, fallbacks }))) : null;
    return finishLead({ lead, flags, ares, ai }, { company, teamEmail });
  }
  let ai = null;
  let hidden = null;
  let restored = null;
  if (askClaude) {
    const sent = hideRequest(lead.message);
    const check = checkHidden(await shield.hide(sent), { lang: sent.lang, filter });
    hidden = check.ok
      ? { lang: sent.lang, held: check.held, kinds: check.kinds, count: check.count, code: "" }
      : { lang: sent.lang, held: {}, kinds: [], count: 0, code: check.code };
    if (!check.ok) {
      ai = { ok: false, reason: `filter_down: ${check.code}` };
    } else {
      const hiddenLead = { message: check.text };
      const request = claudeRequest(hiddenLead, ares, { model, fallbacks, system: triageSystem({ shield: true }) });
      ai = parseClaudeResponse(await askClaude(hiddenLead, ares, request));
      if (ai.ok) {
        restored = checkRestored(await shield.restore(restoreRequest(hidden, ai.triage)), { lang: hidden.lang, held: hidden.held, triage: ai.triage, filter });
        ai = { ...ai, triage: restored.triage, draftCleaned: !!(ai.draftCleaned || restored.draftCleaned) };
      }
    }
  }
  const done = finishLead({ lead, flags: [...flags, ...(restored ? restored.flags : [])], ares, ai }, { company, teamEmail });
  return { ...done, shield: shieldSummary(hidden, restored) };
}
