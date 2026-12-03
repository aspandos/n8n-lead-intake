import { CHECK_CODES, MODEL_PATTERN, RECEIPT_CATEGORIES, RECEIPT_PRIORITIES, UNSENT_REASONS, isHex64 } from "./receipts.js";

// The receipt row a stored lead gets (DESIGN-RECEIPTS.md sections 4.1 and 5): Code node "Účtenka" turns the result
// of "Dokonči" (finishLead in src/logic/pipeline.js) into one row of the Data Table `uctenky`. Every value comes from
// a fixed set or from a build-time hash, so nothing the visitor or the AI typed can reach a receipt: the raw AI
// failure text ("request_failed: <error message>", "refusal <category>") is mapped to a fixed code, the model id is
// pattern-checked, and the flags pass through an allowlist.

/**
 * Why the rules sorted the lead (section 4.3), from finishLead's `ai` and `flags`; "" when Claude answered.
 */
export function reasonCode(ai, flags) {
  if (ai && ai.ok === true) return "";
  const raw = ai && typeof ai.reason === "string" ? ai.reason : "";
  // "filter_down: <code>" (Výsledek skrytí, DESIGN-SHIELD.md 4.6) comes first: no request reached Claude, so no
  // later check may read it as a failed call.
  if (raw.startsWith("filter_down")) return "filter_down";
  if (Array.isArray(flags) && flags.includes("ai_daily_cap")) return "daily_cap";
  if (raw === "" || raw === "ai_off") return "ai_off";
  if (raw.startsWith("request_failed")) return "request_failed";
  const http = /^http_([1-5]\d\d)\b/.exec(raw);
  if (http) return `http_${http[1]}`;
  if (raw.startsWith("refusal")) return "refusal";
  if (raw === "stop_max_tokens") return raw;
  if (raw.startsWith("stop_")) return "stop_other";
  if (raw === "bad_json") return raw;
  return "other";
}

/**
 * The `uctenky` row for one finished lead: exactly the columns of section 4.1, without the system columns (id and
 * createdAt come from the insert). `versions` is config.versions, written into every "Nastavení" node by the build.
 * Throws when the build's versions are missing (a hand-edited config): the run then fails and the error workflow
 * reports it, rather than storing a receipt the seal would have to reject.
 */
export function receiptRow(done, versions) {
  const v = versions !== null && typeof versions === "object" ? versions : {};
  if (!isHex64(v.workflow)) throw new Error("receiptRow: config.versions.workflow is missing; rebuild with npm run build and load again");
  const ai = done && done.ai !== null && typeof done.ai === "object" ? done.ai : {};
  const flags = done && Array.isArray(done.flags) ? done.flags : [];
  const claude = done.source === "ai" && ai.ok === true;
  const reason = claude ? "" : reasonCode(ai, flags);
  const sent = claude || !UNSENT_REASONS.includes(reason);
  if (sent && !isHex64(v.prompt)) throw new Error("receiptRow: config.versions.prompt is missing; rebuild with npm run build and load again");
  const model = typeof ai.model === "string" && MODEL_PATTERN.test(ai.model) ? ai.model : "unknown";
  const triage = done.triage !== null && typeof done.triage === "object" ? done.triage : {};
  const status = done.ares && typeof done.ares.status === "string" ? done.ares.status : "";
  return {
    v: 1,
    path: claude ? "claude" : "rules",
    reason,
    model: claude ? model : "",
    fallback: claude && ai.fallbackRan === true,
    category: RECEIPT_CATEGORIES.includes(triage.category) ? triage.category : "dotaz",
    priority: RECEIPT_PRIORITIES.includes(triage.priority) ? triage.priority : "stredni",
    // CHECK_CODES is sorted, so the filter keeps the codes ascending and unique.
    checks: CHECK_CODES.filter((code) => flags.includes(code)).join(","),
    ares_found: status === "found" || status === "closed",
    prompt: sent ? v.prompt : "",
    workflow: v.workflow,
  };
}
