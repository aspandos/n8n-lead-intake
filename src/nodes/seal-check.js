// @uses ../logic/seal.js
// Code node "Zkontroluj den": the seal request {date, prev_root} from the host cron job (webhook pecet-dne) or from
// the test webhook pecet-test, which may also pass "rows" (used instead of reading the table) and "now" (instead of
// the clock). Answers 400 (bad date or prev_root) or 409 (the day is not over until 00:30 UTC of the next day), or
// passes on the range to read. Test mode follows the trigger that fired, never the body's shape.
const input = $input.first().json;
const test = $("Test (JSON)").isExecuted;
const body = input.body !== null && typeof input.body === "object" && !Array.isArray(input.body) ? input.body : {};
const nowMs = test && typeof body.now === "string" && Number.isFinite(Date.parse(body.now)) ? Date.parse(body.now) : Date.now();
return [{ json: checkSealRequest(body, nowMs, { test }) }];
