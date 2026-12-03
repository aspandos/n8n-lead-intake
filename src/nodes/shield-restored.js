// @uses ../logic/shield.js
// Code node "Výsledek vrácení" (builds with the personal-data filter only): Claude's checked answer with the details
// back from "Vrať údaje" (full response, or its error item). The summary gets back only the kinds the service's
// policy allows, the reply draft never gets a detail (every stand-in in it becomes "(vynecháno)" or "(left out)"),
// and checkTriage() runs again on the result. A failed call keeps Claude's category and priority, the summary keeps
// its stand-ins and the draft gets the markers (flag filter_restore_failed). `restore` holds no value or text, only
// what "Dokonči" and the test answer report.
const res = $input.first().json;
const evaluated = $("Vyhodnoť AI").last().json.aiResult;
const hidden = $("Výsledek skrytí").first().json.shield;
const c = $("Výsledek ARES").first().json.config;
const back = checkRestored(
  { statusCode: res.statusCode, body: res.body, headers: res.headers, error: res.error ? (res.error.message || String(res.error)) : undefined },
  { lang: hidden.lang, held: hidden.held, triage: evaluated.triage, filter: c.versions && c.versions.filter },
);
return [{
  json: {
    aiResult: { ...evaluated, triage: back.triage, draftCleaned: !!(evaluated.draftCleaned || back.draftCleaned) },
    restore: { ok: back.ok, code: back.code, leftover: back.leftover, draftRemoved: back.draftRemoved, flags: back.flags },
  },
}];
