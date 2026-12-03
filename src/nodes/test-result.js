// @uses ../logic/receipt.js
// Code node "Výsledek testu": what the test webhook answers (it returns the last node's output). Only what the tests
// check: no settings, no team e-mail and no outbox. `receipt` is the row "Účtenka" would store for this lead (a test
// run stores nothing, so it has no number or time); `aiEnabled` lets the tests make sure the build is rules-only.
// `shield` is what the personal-data filter did (called, ok, the failure, the kinds and number of details hidden,
// a stand-in left over, markers put into the draft), copied field by field so no value or text can ride along; a
// build or a run without the filter answers called: false.
const x = $input.first().json;
const c = x.config && typeof x.config === "object" ? x.config : {};
const s = x.shield !== null && typeof x.shield === "object" && !Array.isArray(x.shield) ? x.shield : {};
return [{
  json: {
    rejected: x.rejected === true,
    errors: x.errors || [],
    flags: x.flags || [],
    ares: x.ares ?? null,
    triage: x.triage ?? null,
    source: x.source ?? "",
    ai: x.ai ?? null,
    row: x.row ?? null,
    customer: !!x.customer,
    team: !!x.team,
    receipt: x.rejected === false && x.triage ? receiptRow(x, c.versions) : null,
    aiEnabled: c.aiEnabled === true,
    shield: {
      called: s.called === true,
      ok: s.ok === true,
      reason: typeof s.reason === "string" && /^[a-z0-9_: ]{0,60}$/.test(s.reason) ? s.reason : "",
      kinds: Array.isArray(s.kinds) ? s.kinds.filter((k) => typeof k === "string" && /^[a-z_]{1,40}$/.test(k)) : [],
      count: Number.isInteger(s.count) ? s.count : 0,
      leftover: s.leftover === true,
      draftRemoved: Number.isInteger(s.draftRemoved) ? s.draftRemoved : 0,
    },
  },
}];
