// @uses ../logic/emails.js
// Code node "Popis chyby": the Error Trigger's data as an alert for the team.
const data = $input.first().json;
const c = $("Nastavení").first().json.config || {};
const alert = errorEmail(data);
return [{
  json: {
    route: c.output === "google" ? "google" : "local",
    config: c,
    alert,
    outbox: { prijato: new Date().toISOString(), druh: "chyba", komu: c.teamEmail || "", predmet: alert.subject, text: alert.text },
  },
}];
