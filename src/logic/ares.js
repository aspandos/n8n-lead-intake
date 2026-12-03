// ARES, the Czech business register (ares.gov.cz). One GET per IČO, no key:
// https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{ico}
// It wants exactly 8 digits (400 otherwise) and does not check the checksum: an IČO with a wrong check digit just
// comes back 404, so the form checks it first.

export const ARES_URL = "https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/";

// The common legal-form codes (ARES code list "PravniForma"); others are shown as their code.
export const LEGAL_FORMS = {
  "101": "fyzická osoba podnikající (živnost)",
  "105": "fyzická osoba podnikající",
  "107": "zemědělský podnikatel, fyzická osoba",
  "111": "veřejná obchodní společnost",
  "112": "společnost s ručením omezeným",
  "121": "akciová společnost",
  "141": "obecně prospěšná společnost",
  "205": "družstvo",
  "301": "státní podnik",
  "325": "organizační složka státu",
  "331": "příspěvková organizace",
  "706": "spolek",
  "801": "obec nebo městská část",
};
// Sole traders: their "firm" name is a person's name, so it is not passed on to the AI step. 102, 103, 104, 106 and
// 108 are natural-person forms the code list retired between 2009 and 2013; ARES still holds records that carry them.
const PERSON_FORMS = new Set(["101", "102", "103", "104", "105", "106", "107", "108", "424", "425"]);

/**
 * The register's answer as the lead needs it. `statusCode` and `body` come from the HTTP call (full response,
 * never throwing on 4xx); `skipped` is true when the lead gave no IČO, `invalid` when it gave one that fails the
 * checksum (neither is looked up).
 * status: found | closed | not_found | error | invalid | skipped. A firm counts as closed when the record has a
 * datumZaniku or the commercial or basic register marks it ZANIKLY (closed firms seen in ARES carry no date).
 */
export function parseAres({ statusCode, body, skipped, invalid, error } = {}) {
  const empty = { firm: "", seat: "", legalForm: "", founded: "", closed: "", dic: "", person: false, liquidation: false };
  if (invalid) return { status: "invalid", ...empty };
  if (skipped) return { status: "skipped", ...empty };
  let data = body;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  if (statusCode === 404 || data?.kod === "NENALEZENO") return { status: "not_found", ...empty };
  if (error || statusCode !== 200 || !data || typeof data !== "object" || !data.obchodniJmeno) {
    const detail = String(error || data?.popis || data?.kod || `HTTP ${statusCode ?? "?"}`).slice(0, 200);
    return { status: "error", detail, ...empty };
  }
  const reg = data.seznamRegistraci || {};
  const closedFlag = reg.stavZdrojeVr === "ZANIKLY" || reg.stavZdrojeRos === "ZANIKLY";
  const closed = data.datumZaniku ? String(data.datumZaniku) : closedFlag ? "ano" : "";
  const form = String(data.pravniForma ?? "");
  const firm = String(data.obchodniJmeno);
  return {
    status: closed ? "closed" : "found",
    firm,
    seat: String(data.sidlo?.textovaAdresa ?? ""),
    legalForm: LEGAL_FORMS[form] || form,
    founded: String(data.datumVzniku ?? ""),
    closed,
    dic: String(data.dic ?? data.dicSkDph ?? ""),
    person: PERSON_FORMS.has(form),
    liquidation: /v likvidaci/i.test(firm),
  };
}
