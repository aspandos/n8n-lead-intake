// Code node "Limit AI": the daily AI cap (config.aiDailyCap, live form only). "Zapiš volání AI" has just added this
// run's row to the ai_volani table and "Volání AI dnes" read back up to cap + 1 of today's rows (Prague date).
// Counting after the insert, runs that arrive together each see the others' rows, so a burst errs towards the rules,
// never past the cap. Over the cap, the lead goes to the rules with the flag "ai_daily_cap".
const lead = $("Výsledek ARES").first().json;
const calls = $input.all().filter((item) => item.json && item.json.den).length;
const over = calls > Number(lead.config.aiDailyCap);
return [{ json: { ...lead, useAi: !over, flags: over ? [...lead.flags, "ai_daily_cap"] : lead.flags } }];
