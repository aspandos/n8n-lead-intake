// @uses ../logic/ares.js
// Code node "Výsledek ARES": the register's answer added to the lead ("invalid" when the IČO fails the checksum,
// "skipped" when there is none). Its input comes either from the HTTP node "ARES" (full response, or an error item)
// or straight from "Má IČO?".
const prep = $("Připrav poptávku").first().json;
const res = $input.first().json;
const fromHttp = $("ARES").isExecuted;
const ares = fromHttp
  ? parseAres({ statusCode: res.statusCode, body: res.body, error: res.error ? (res.error.message || String(res.error)) : undefined })
  : parseAres(prep.lead.ico ? { invalid: true } : { skipped: true });
return [{ json: { ...prep, ares } }];
