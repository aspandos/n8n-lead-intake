import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanIco, icoChecksumValid } from "../../src/logic/ico.js";
import { normalizeLead } from "../../src/logic/normalize.js";
import { parseAres } from "../../src/logic/ares.js";
import { detectLanguage, firstSentence, ruleTriage } from "../../src/logic/triage-rules.js";
import { customerEmail, teamEmail, sheetRow, errorEmail } from "../../src/logic/emails.js";
import { dayBefore, morningReport } from "../../src/logic/report.js";

test("IČO checksum: real IČOs pass, a changed digit fails, remainders 0 and 1 map to 1 and 0", () => {
  for (const ico of ["00006947", "27082440", "26168685"]) assert.equal(icoChecksumValid(ico), true, ico);
  assert.equal(icoChecksumValid("27082441"), false);
  assert.equal(icoChecksumValid("1234567"), false);
  assert.equal(icoChecksumValid("abcdefgh"), false);
  // sum % 11 === 0 -> check digit 1; sum % 11 === 1 -> check digit 0
  const digit = (seven) => {
    let s = 0;
    for (let i = 0; i < 7; i++) s += Number(seven[i]) * (8 - i);
    return s % 11;
  };
  let r0, r1;
  for (let n = 1000000; n < 1001000 && !(r0 && r1); n++) {
    const seven = String(n).padStart(7, "0");
    if (digit(seven) === 0) r0 = seven;
    if (digit(seven) === 1) r1 = seven;
  }
  assert.equal(icoChecksumValid(r0 + "1"), true);
  assert.equal(icoChecksumValid(r1 + "0"), true);
});

test("cleanIco strips spaces and pads short numbers", () => {
  assert.equal(cleanIco(" 270 824 40 "), "27082440");
  assert.equal(cleanIco("6947"), "00006947");
  assert.equal(cleanIco(""), "");
  assert.equal(cleanIco(undefined), "");
});

test("cleanIco drops a pasted label and a company DIČ's CZ", () => {
  for (const v of ["IČO: 27082440", "IČ 27082440", "ičo:27082440", "ICO 27082440", "IČO. 270 824 40", "CZ27082440", "DIČ: CZ27082440"]) {
    assert.equal(cleanIco(v), "27082440", v);
  }
  assert.equal(cleanIco("IČO:"), "");
  assert.equal(icoChecksumValid(cleanIco("CZ8001011234")), false); // a person's DIČ: a birth number, not an IČO
  assert.equal(icoChecksumValid(cleanIco("IČO: 2708244O")), false); // a letter O stays invalid
});

test("normalizeLead: errors stop a lead, flags only mark it", () => {
  const ok = normalizeLead({ name: "  Jana  Nováková ", email: "Jana@Example.COM", ico: "27082440", message: "Dobrý den", consent: ["Souhlasím"] }, "2026-11-02T10:00:00.000Z");
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.flags, []);
  assert.equal(ok.lead.name, "Jana Nováková");
  assert.equal(ok.lead.email, "jana@example.com");
  assert.equal(ok.aresNeeded, true);

  const bad = normalizeLead({ email: "not-an-email", ico: "12345678", message: "", consent: false });
  // An invalid address is a flag (kept for the team, as typed), not an error.
  assert.deepEqual(bad.errors, ["consent_missing"]);
  assert.deepEqual(bad.flags, ["email_invalid", "name_missing", "message_empty", "ico_invalid"]);
  assert.equal(bad.lead.email, "not-an-email");
  assert.equal(bad.aresNeeded, false);

  assert.deepEqual(normalizeLead(null).errors, ["email_missing", "consent_missing"]);
  assert.ok(normalizeLead({ email: "a@b.cz", consent: true, message: "x".repeat(6000) }).flags.includes("message_truncated"));
});

test("parseAres covers found, closed, not found, errors and skipped", () => {
  const found = parseAres({ statusCode: 200, body: { ico: "27082440", obchodniJmeno: "Alza.cz a.s.", sidlo: { textovaAdresa: "Jankovcova 1522/53, Holešovice, 17000 Praha 7" }, pravniForma: "121", datumVzniku: "2003-08-26", dic: "CZ27082440" } });
  assert.equal(found.status, "found");
  assert.equal(found.firm, "Alza.cz a.s.");
  assert.equal(found.seat, "Jankovcova 1522/53, Holešovice, 17000 Praha 7");
  assert.equal(found.legalForm, "akciová společnost");
  assert.equal(found.person, false);
  assert.equal(parseAres({ statusCode: 200, body: { obchodniJmeno: "X s.r.o.", datumZaniku: "2015-01-01" } }).status, "closed");
  const bxz = parseAres({ statusCode: 200, body: { obchodniJmeno: "BXZ Czech, a.s. v likvidaci", pravniForma: "121", seznamRegistraci: { stavZdrojeVr: "ZANIKLY", stavZdrojeRes: "AKTIVNI" } } });
  assert.equal(bxz.status, "closed");
  assert.equal(bxz.liquidation, true);
  assert.equal(parseAres({ statusCode: 200, body: { obchodniJmeno: "Jan Novák", pravniForma: "101" } }).person, true);
  // Every natural-person form of ARES's code list, the retired ones included (records with them still exist).
  for (const form of ["101", "102", "103", "104", "105", "106", "107", "108", "424", "425"]) {
    assert.equal(parseAres({ statusCode: 200, body: { obchodniJmeno: "Jan Novák", pravniForma: form } }).person, true, form);
  }
  for (const form of ["111", "112", "121", "421", "", "1020"]) {
    assert.equal(parseAres({ statusCode: 200, body: { obchodniJmeno: "Sklo", pravniForma: form } }).person, false, form);
  }
  assert.equal(parseAres({ statusCode: 200, body: { obchodniJmeno: "Allwyn Česko a.s.", dicSkDph: "CZ699003312" } }).dic, "CZ699003312");
  assert.equal(parseAres({ statusCode: 404, body: { kod: "NENALEZENO" } }).status, "not_found");
  assert.equal(parseAres({ statusCode: 200, body: '{"kod":"NENALEZENO"}' }).status, "not_found");
  assert.equal(parseAres({ statusCode: 500, body: "oops" }).status, "error");
  assert.equal(parseAres({ error: "ETIMEDOUT" }).status, "error");
  assert.equal(parseAres({ skipped: true }).status, "skipped");
});

test("language, summary and rule triage", () => {
  assert.equal(detectLanguage("Dobrý den, prosím o cenovou nabídku."), "cs");
  assert.equal(detectLanguage("Hello, we would like a quote for 200 units."), "en");
  assert.equal(detectLanguage("Guten Tag"), "other");
  assert.equal(detectLanguage(""), "cs");
  assert.equal(firstSentence("První věta. Druhá věta."), "První věta.");
  assert.equal(firstSentence("x".repeat(300)).length, 160);

  const t = (message, ares) => ruleTriage({ message }, ares ?? { status: "skipped" });
  assert.deepEqual(
    [t("Dobrý den, prosím o cenovou nabídku na 50 kusů.").category, t("Dobrý den, prosím o cenovou nabídku na 50 kusů.").priority],
    ["poptavka", "stredni"],
  );
  assert.equal(t("Poptáváme 50 kusů.", { status: "found" }).priority, "vysoka");
  assert.deepEqual([t("Reklamace: výrobek přišel rozbitý.").category, t("Reklamace: výrobek přišel rozbitý.").priority], ["reklamace", "vysoka"]);
  assert.equal(t("We offer SEO services, first page of Google guaranteed! http://a.example http://b.example").category, "spam");
  assert.equal(t("Kdy máte otevřeno?").category, "dotaz");
  assert.equal(t("Kdy máte otevřeno?").priority, "nizka");
  assert.equal(t("Potřebuji to urgentně, kdy máte otevřeno?").priority, "stredni");
  assert.equal(t("I moved to Seoul and have a question.").category, "dotaz");
  assert.equal(t("Hello, how much would 200 units cost?").language, "en");
  assert.ok(t("Hello, how much would 200 units cost?").reply_draft.startsWith("Hello"));
  assert.equal(t("Nabízíme SEO, zvýšení návštěvnosti.").reply_draft, "");
  assert.equal(t("").summary, "(bez textu)");
});

test("customer e-mail never quotes the message; team e-mail escapes HTML", () => {
  const lead = { receivedAt: "2026-11-02T10:00:00.000Z", name: "Jana", email: "jana@example.com", ico: "", message: "<script>alert(1)</script> Buy now http://spam.example" };
  const c = customerEmail(lead, "cs", "Demo s.r.o.");
  assert.ok(!c.text.includes("spam.example"));
  assert.ok(!c.html.includes("<script>"));
  assert.equal(c.to, "jana@example.com");
  assert.ok(customerEmail(lead, "en", "Demo s.r.o.").subject.startsWith("We have received"));
  const triage = { category: "dotaz", priority: "nizka", summary: "<b>x</b>", language: "cs", reply_draft: "Dobrý den" };
  const team = teamEmail(lead, { status: "skipped" }, triage, { source: "rules", flags: ["ico_missing"] });
  assert.ok(!team.html.includes("<script>"));
  assert.ok(team.html.includes("&lt;script&gt;"));
  assert.ok(team.subject.startsWith("[nízká] dotaz"));
  assert.ok(team.text.includes("pravidla"));
  assert.equal(sheetRow(lead, { status: "found", firm: "A", seat: "B" }, triage, "ai")["Třídění"], "AI");
});

test("error alert names the workflow, node and message, escaped", () => {
  const e = errorEmail({ workflow: { name: "Poptávky" }, execution: { id: "42", url: "http://localhost:5678/workflow/1/executions/42", lastNodeExecuted: "Gmail: tým", error: { message: "Invalid <grant>" }, mode: "trigger" } });
  assert.equal(e.subject, "Chyba v automatizaci: Poptávky, uzel Gmail: tým");
  assert.ok(e.text.includes("executions/42"));
  assert.ok(e.html.includes("Invalid &lt;grant&gt;"));
  assert.equal(errorEmail({}).subject, "Chyba v automatizaci: workflow");
});

test("review fixes: complaint stems, links, SEO pitches, language, sentence ends", () => {
  const t = (message, ares) => ruleTriage({ message }, ares ?? { status: "skipped" });
  for (const m of ["Dobrý den, dodaný kus je vadný.", "Přišlo nám vadné zboží.", "Zboží má vadu.", "Dobrý den, chci reklamovat objednávku 123.", "Reklamuji zboží z objednávky 123.", "Hi, the lamp I bought doesn’t work."]) {
    assert.equal(t(m).category, "reklamace", m);
  }
  assert.equal(t("Nevadí, když to bude až zítra? Kdy máte otevřeno?").category, "dotaz");
  assert.equal(t("Dobrý den, poptáváme tyto produkty: https://www.vase-firma.cz/a a https://www.vase-firma.cz/b").category, "poptavka");
  assert.equal(t("We noticed broken links on your website. Our SEO team can fix them. http://seo.example").category, "spam");
  assert.equal(detectLanguage("Hello, please send a price list. José García"), "en");
  assert.equal(detectLanguage("Hello, could you send a quote for 200 glasses? Regards, René Šťastný"), "en");
  assert.equal(detectLanguage("Poptávka: 40 váz s logem, termín do pátku. Děkuji, Jana Nováková"), "cs");
  assert.equal(firstSentence("Zákazník poptává 40 váz do 15. prosince. Druhá věta."), "Zákazník poptává 40 váz do 15. prosince.");
  assert.equal(firstSentence("Firma Demo s.r.o. žádá o nabídku. Druhá věta."), "Firma Demo s.r.o. žádá o nabídku.");
  assert.equal(firstSentence("Dne 3. 11. přišla vadná zásilka č. 123. Prosíme o výměnu."), "Dne 3. 11. přišla vadná zásilka č. 123.");
  assert.equal(firstSentence("Alza.cz a.s. Poptáváme 50 ks."), "Alza.cz a.s. Poptáváme 50 ks.");
  assert.equal(t("Hi, the lamp I bought doesn´t work.").category, "reklamace", "Czech-keyboard apostrophe");
  const long = normalizeLead({ email: `jana@${"a".repeat(240)}.example.com`, consent: true });
  assert.ok(long.flags.includes("email_invalid") && long.errors.length === 0, "a too-long address is flagged");
  assert.equal(long.lead.email, "", "a too-long address is dropped, not cut");
  assert.equal(parseAres({ invalid: true }).status, "invalid");
});

test("second review: language, spam against complaints, joined links, negations, long texts", () => {
  const t = (message) => ruleTriage({ message }, { status: "skipped" });
  for (const m of ["Je to skladem? Kolik to stojí?", "Kolik to stojí a kdy to dorazí?", "Funguje to i s Win 11? Jak to nastavit?",
    "Objednal jsem to minuly tyden a jeste to neprislo.", "Kolik stojí 200 sklenic? Thank you", "Chci objednat 50 váz. Best regards, Petr",
    "Poptávám 200 sklenic, díky. Best regards", "Chci objednat 50 váz.\n\nBest regards,\nPetr"]) {
    assert.equal(detectLanguage(m), "cs", m);
  }
  for (const m of ["Hello, please send a price list. René Šťastný", "Hi, the lamp doesn't work. Tomáš Dvořák",
    "Hello, we need 200 glasses by Friday.\n\nS pozdravem,\nJana Nováková"]) {
    assert.equal(detectLanguage(m), "en", m);
  }
  for (const m of ["Hardwarová peněženka na kryptoměny, kterou jsme u Vás koupili, nefunguje. Chci vrátit peníze.",
    "The crypto wallet I bought is broken, I want a refund.", "Reklamace: SEO audit, který jsme objednali, nebyl dodán.",
    "Complaint about your web design services: the site you built is broken.", "Chci reklamovat vaše SEO služby."]) {
    assert.equal(t(m).category, "reklamace", m);
  }
  assert.equal(t("[url=http://a.example]pills[/url][url=http://b.example]pills[/url][url=http://c.example]pills[/url]").category, "spam");
  assert.equal(t("Hi http://a.example,http://b.example,http://c.example").category, "spam");
  assert.equal(t("Minulá zásilka dorazila bez vady, chtěli bychom objednat znovu 50 ks.").category, "poptavka");
  assert.equal(t("Výrobek byl bez vady, jen jsem se chtěl zeptat na cenu.").category, "dotaz");
  // A quantity of goods is an inquiry without an inquiry word; other numbers are not.
  for (const m of ["Dobrý den, potřebuji čokoládové preclíky. 10000 balení", "Chceme 300 litrů piva na pátek.", "Potřebujeme 10 000 ks.",
    "Máte 50ks skladem?", "We need 200 pieces by Friday.", "Šlo by 5 l?"]) {
    assert.equal(t(m).category, "poptavka", m);
  }
  for (const m of ["Bydlíme 5 km od vás, máte otevřeno i v sobotu?", "Kolik kg unese vozík?", "Jsem u vás 3 roky, jak změním adresu?"]) {
    assert.equal(t(m).category, "dotaz", m);
  }
  const digits = "1 ".repeat(2500);
  const t1 = performance.now();
  t(digits);
  assert.ok(performance.now() - t1 < 100, "the quantity rule stays linear");
  assert.equal(firstSentence("Firma Sklo s. r. o. Poptáváme 50 sklenic. Druhá věta."), "Firma Sklo s. r. o. Poptáváme 50 sklenic.");
  const crafted = "x".repeat(3300) + " ks. A".repeat(280);
  const t0 = performance.now();
  firstSentence(crafted);
  assert.ok(performance.now() - t0 < 100, "firstSentence stays linear");
  assert.equal(morningReport([], "garbage").total, 0, "an unreadable time does not throw");
  assert.equal(morningReport([], "").total, 0);
});

test("morning report runs from the previous 07:30 Prague report, across daylight-saving changes", () => {
  assert.equal(new Date(dayBefore(Date.parse("2026-11-02T06:30:00.000Z"))).toISOString(), "2026-11-01T06:30:00.000Z");
  assert.equal(new Date(dayBefore(Date.parse("2026-10-25T06:30:00.000Z"))).toISOString(), "2026-10-24T05:30:00.000Z", "25 h after the clocks go back");
  assert.equal(new Date(dayBefore(Date.parse("2026-03-29T05:30:00.000Z"))).toISOString(), "2026-03-28T06:30:00.000Z", "23 h after the clocks go forward");
  const lead = [{ prijato: "2026-10-24T05:45:00.000Z", kategorie: "dotaz", priorita: "nízká" }];
  assert.equal(morningReport(lead, "2026-10-24T05:30:00.000Z").total, 0);
  assert.equal(morningReport(lead, "2026-10-25T06:30:00.000Z").total, 1, "the lead at 07:45 CEST is in the next report");
  const manual = morningReport([{ prijato: "2026-11-02T05:00:00.000Z", jmeno: "Telefon" }], "2026-11-02T06:30:00.000Z");
  assert.equal(manual.byCategory.neuvedeno, 1);
  assert.ok(!manual.text.includes(":  "), "no empty label");
  // No name and an address too long to store (email_invalid, kept as ""): the urgent line still names something.
  const nobody = morningReport([{ prijato: "2026-11-02T05:00:00.000Z", jmeno: "", email: "", kategorie: "reklamace", priorita: "vysoká", shrnuti: "rozbitá zásilka" }], "2026-11-02T06:30:00.000Z");
  assert.ok(nobody.text.includes("- bez kontaktu: rozbitá zásilka"), nobody.text);
});

test("morning report counts the last 24 hours only", () => {
  const rows = [
    { "Přijato": "2026-11-02T05:00:00.000Z", "Jméno": "A", "Kategorie": "poptávka", "Priorita": "vysoká", "Shrnutí": "50 kusů", "Firma": "Alza.cz a.s." },
    { "Přijato": "2026-11-01T20:00:00.000Z", "Jméno": "B", "Kategorie": "spam", "Priorita": "vysoká", "Shrnutí": "SEO" },
    { "Přijato": "2026-11-01T06:00:00.000Z", "Jméno": "C", "Kategorie": "dotaz", "Priorita": "nízká", "Shrnutí": "25 hodin staré" },
    { "Přijato": "2026-10-30T09:00:00.000Z", "Jméno": "D", "Kategorie": "dotaz", "Priorita": "nízká", "Shrnutí": "starý" },
    { "Přijato": "not a date", "Jméno": "E" },
  ];
  const r = morningReport(rows, "2026-11-02T06:30:00.000Z");
  assert.equal(r.total, 2);
  assert.equal(r.urgent, 1);
  assert.equal(r.byCategory["poptávka"], 1);
  assert.equal(r.byCategory["spam"], 1);
  assert.ok(r.text.includes("Alza.cz a.s."));
  assert.ok(r.subject.includes("2 nové zprávy"));
  assert.equal(morningReport([], "2026-11-02T06:30:00.000Z").subject.includes("žádné nové poptávky"), true);
});

test("morning report counts the receipts of the same window whose filter failed (filter_down)", () => {
  const now = "2026-11-02T06:30:00.000Z";
  const rows = [{ prijato: "2026-11-02T05:00:00.000Z", jmeno: "A", kategorie: "dotaz", priorita: "nízká", shrnuti: "otázka" }];
  const receipts = [
    { reason: "filter_down", createdAt: "2026-11-02T05:00:01.000Z" },
    { reason: "filter_down", createdAt: new Date("2026-11-01T07:00:00.000Z") }, // a Date, as n8n may hand it over
    { reason: "filter_down", createdAt: "2026-11-01T06:00:00.000Z" }, // before the previous report
    { reason: "ai_off", createdAt: "2026-11-02T05:00:00.000Z" },
    { reason: "filter_down", createdAt: "not a date" },
    { reason: "filter_down" },
    null,
  ];
  const r = morningReport(rows, now, receipts);
  assert.equal(r.filterDown, 2);
  assert.ok(r.subject.endsWith(", filtr osobních údajů selhal u 2 poptávek"), r.subject);
  assert.ok(r.text.endsWith("Filtr osobních údajů selhal u 2 poptávek: roztřídila je pravidla a k Claude se z nich nic neodeslalo. Zkontrolujte, že služba filtru běží."), r.text);
  assert.ok(r.html.includes("selhal u 2 poptávek"));
  const one = morningReport([], now, receipts.slice(0, 1));
  assert.ok(one.subject.endsWith("žádné nové poptávky, filtr osobních údajů selhal u 1 poptávky"), one.subject);
  // Without receipts, or with none of filter_down, the report is what it was.
  for (const none of [undefined, [], "not a list", receipts.slice(3)]) {
    const plain = morningReport(rows, now, none);
    assert.equal(plain.filterDown, 0);
    assert.ok(!plain.subject.includes("filtr") && !plain.text.includes("Filtr"), plain.subject);
    assert.deepEqual({ ...plain, filterDown: undefined }, { ...morningReport(rows, now), filterDown: undefined });
  }
});
