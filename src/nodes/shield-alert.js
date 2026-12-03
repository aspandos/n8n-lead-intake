// @uses ../logic/shield.js
// Code node "Upozornění (filtr)": runs after "Filtr selhal?" when the stored lead's receipt has the reason filter_down
// (the filter failed and the rules sorted the lead). One alert row for odchozi_posta with the receipt's number, its time
// and the failure code; no value of the lead.
const done = $("Dokonči").first().json;
return [{
  json: shieldAlert({
    receipt: $("Zapiš účtenku").first().json,
    flags: done.flags,
    teamEmail: (done.config || {}).teamEmail,
    nowMs: Date.now(),
  }),
}];
