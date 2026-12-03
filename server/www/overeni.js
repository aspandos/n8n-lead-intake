// /overeni: draws the page from the checks in overeni-core.js (DESIGN-RECEIPTS.md, section 8). Every value reaches
// the page through textContent or created elements, never innerHTML (the page's CSP requires Trusted Types).
// Every text stands twice, in a lang="cs" and a lang="en" element (the cs() and en() helpers below); lang.js shows one
// language at a time (server/www/lang.js, its header is the contract). Without lang.js the page shows both, Czech first
// and English after it in violet, as before.
import {
  KEEP_DAYS, checkChain, checkDayText, checkReceipts, czPlural, entryHash, fileName, hasSubtle, isHex64, parseFragment,
  sampleDays, shiftDate, tamper, CATEGORIES, PRIORITIES,
} from "/overeni-core.js";

const DATA = "/overeni/data/";

const CATEGORY = { poptavka: ["poptávka", "inquiry"], reklamace: ["reklamace", "complaint"], dotaz: ["dotaz", "question"], spam: ["spam", "spam"] };
const PRIORITY = { vysoka: ["vysoká", "high"], stredni: ["střední", "medium"], nizka: ["nízká", "low"] };
const CHECK = {
  ico_invalid: ["chybné IČO", "invalid IČO"],
  ico_missing: ["bez IČO", "no IČO"],
  message_empty: ["prázdná zpráva", "empty message"],
  message_truncated: ["zkrácená zpráva", "message cut short"],
  name_missing: ["bez jména", "no name"],
};
// Section 4.3 of the design, the same labels as the result page's box (test/unit/receipts.test.js holds this list to
// REASON_LABELS in src/logic/receipts.js; http_NNN is built in reasonLabel below).
const REASON = {
  ai_off: ["AI je vypnutá", "AI is switched off"],
  daily_cap: ["denní limit volání AI je vyčerpaný", "the daily AI limit is used up"],
  request_failed: ["spojení s AI selhalo", "the connection to the AI failed"],
  refusal: ["AI odpověď odmítla", "the AI declined to answer"],
  stop_max_tokens: ["odpověď AI byla příliš dlouhá", "the AI's answer was too long"],
  stop_other: ["odpověď AI nebyla dokončená", "the AI's answer was not finished"],
  bad_json: ["odpověď AI neměla správný tvar", "the AI's answer had the wrong shape"],
  filter_down: ["filtr osobních údajů neodpověděl", "the personal-data filter did not answer"],
  other: ["jiná chyba AI", "another AI error"],
};
// Plain words (the owner's ask, 4 Nov 2026: every entry readable by a customer or shop staff with no IT background).
// The page says "kontrolní kód" (check code) for a hash and "kód dne" for a day's root; the technical names, block
// numbers and hashes sit in the collapsed "Technické podrobnosti" boxes. Each status says what happened, whether it
// is fine and what the reader can do.
const ERRORS = {
  n8n_unreachable: ["Poslední pečetění se nepovedlo, protože automatizace (n8n) neodpovídá. Server to zkusí znovu za hodinu. Nic dělat nemusíte.", "The last seal failed because the automation (n8n) did not answer. The server tries again in an hour. Nothing to do."],
  n8n_error: ["Poslední pečetění se nepovedlo, protože automatizace (n8n) vrátila chybu. Server to zkusí znovu za hodinu. Nic dělat nemusíte.", "The last seal failed because the automation (n8n) returned an error. The server tries again in an hour. Nothing to do."],
  cross_check: ["Server si den před zveřejněním přepočítal a výsledek nesouhlasil, proto nic nezveřejnil. Další dny se nezveřejní, dokud se chyba neopraví; novější účtenky proto zatím nelze ověřit.", "The server recomputed the day before publishing it and the result disagreed, so nothing was published. No further days are published until it is fixed, so newer receipts cannot be checked yet."],
  write_failed: ["Server nemohl zapsat některý soubor. Zda to ovlivnilo některý den, ukazuje tabulka Dny níže.", "The server could not write a file. The Days table below shows whether any day is affected."],
  run_failed: ["Poslední pečetění skončilo nečekanou chybou. Server to zkusí znovu za hodinu. Nic dělat nemusíte.", "The last sealing run stopped on an unexpected error. The server tries again in an hour. Nothing to do."],
  stamp_failed: ["Razítko pro zápis do Bitcoinu se nepodařilo získat. Server to zkusí znovu za hodinu. Nic dělat nemusíte.", "The stamp for the Bitcoin record could not be obtained. The server tries again in an hour. Nothing to do."],
  late_receipts: ["Do už zapečetěného dne přibyly další účtenky. Nepatří do žádného zapečetěného dne, takže je nelze ověřit.", "Receipts arrived for a day already sealed. They belong to no sealed day, so they cannot be checked."],
  // Not "sealing stops": demo-seal.py stops sealing only when anchors.json is unreadable or the newest day file is gone;
  // a gone .ots only skips that day's stamping (review, 4 Nov 2026).
  data_missing: ["Na serveru chybí dříve zveřejněný soubor dne nebo jeho razítko, nebo záznam serveru o nich. Server to hlásí při každém běhu, dokud se soubor neobnoví ze zálohy.", "A day file or stamp published earlier, or the server's record of them, is missing on the server. The server reports this on every run until it is restored from the backup."],
  anchor_mismatch: ["Razítko nesedí s tím, co je skutečně zapsané v Bitcoinu. Na zápis tohoto dne se nelze spolehnout.", "A stamp does not match what is really recorded in Bitcoin. This day's record cannot be relied on."],
  day_changed: ["Server zjistil, že se po zapečetění změnil zveřejněný soubor dne nebo jeho razítko. Program soubor dne nikdy nepřepisuje a razítko nahrazuje jen vlastní novější verzí, takže tuto změnu neudělal. Na tento den se nelze spolehnout.", "The server found that a published day file or its stamp changed after sealing. The program never rewrites a day file and replaces a stamp only with its own newer version, so it did not make this change. This day cannot be relied on."],
};
// The receipt's own field problems (receiptError in overeni-core.js), in words.
const RECEIPT_ERROR = {
  t: ["čas nepatří do jejího dne", "the time is outside its day"], n: ["chybné číslo účtenky", "a wrong receipt number"], order: ["účtenky nejsou ve správném pořadí", "the receipts are out of order"],
};
// The server's journal (index.json "log", DESIGN-RECEIPTS.md section 4.7): fixed codes only, no free text. Each entry
// is one plain sentence: what happened and whether the reader needs to do anything.
const JOURNAL = {
  sealed: ["Účtenky dne byly uzavřeny (zapečetěny) a den byl zveřejněn. V pořádku, nic dělat nemusíte.", "The day's receipts were closed (sealed) and the day was published. All fine, nothing to do.", ""],
  stamped: ["Den dostal razítko a čeká na zápis do Bitcoinu, ten obvykle trvá pár hodin. V pořádku, nic dělat nemusíte.", "The day got its stamp and is waiting to be recorded in Bitcoin, which usually takes a few hours. All fine, nothing to do.", ""],
  anchored: ["Den je zapsaný v Bitcoinu. V pořádku, nic dělat nemusíte.", "The day is recorded in Bitcoin. All fine, nothing to do.", "ok"],
  checked: ["Server porovnal zápis dne s veřejnými údaji Bitcoinu: zápis sedí. V pořádku, nic dělat nemusíte.", "The server checked the day's record against public Bitcoin data, and it matches. All fine, nothing to do.", "ok"],
  mismatch: ["Razítko nesedí s tím, co je zapsané v Bitcoinu. Není to v pořádku: na zápis tohoto dne se nelze spolehnout.", "The stamp does not match what is recorded in Bitcoin. Not fine: this day's record cannot be relied on.", "bad"],
  day_changed: ["Po zapečetění se změnil soubor dne nebo jeho razítko, a to ne programem serveru. Není to v pořádku: na tento den se nelze spolehnout.", "The day file or its stamp changed after sealing, and not by the server's program. Not fine: this day cannot be relied on.", "bad"],
  // The server's own claim, not a fact the page checked: a replaced stamp gets a later block, just like a day sealed
  // again, so the entry names what settles it ("kopie denních souborů uložené jinde", DESIGN-RECEIPTS section 20).
  ots_replaced: ["Razítko dne bylo poškozené, proto ho server nahradil novým. Podle serveru se soubor dne nezměnil. Do Bitcoinu se tak den zapíše později než obvykle. Stejně by ale vypadal i den zapečetěný znovu: jistotu dá kód dne zapamatovaný v tomto prohlížeči nebo kopie souboru dne uložená jinde.", "The day's stamp was damaged, so the server replaced it with a new one. The server says the day file did not change. The day therefore reaches Bitcoin later than usual. A day sealed again would look the same, though: a day code remembered in this browser, or a copy of the day file kept elsewhere, settles it.", "warn"],
  receipts_trimmed: ["Účtenky starší než 7 dní byly smazány, jak uvádějí zásady ochrany údajů. Soubor dne zůstává. V pořádku, nic dělat nemusíte.", "Receipts older than 7 days were deleted, as the privacy notice says. The day file stays. All fine, nothing to do.", ""],
  // Also the server's privacy removal of an unreadable or non-rewritable receipts file (DESIGN-RECEIPTS 12 and 15).
  receipts_removed: ["Účtenky tohoto dne byly odstraněny dřív než po 7 dnech, jinak než běžným mazáním (například proto, že jejich soubor nešel přečíst). Není to v pořádku: účtenky tohoto dne už nelze zkontrolovat.", "This day's receipts were removed before their 7 days were up, not by the normal deletion (for example because their file could not be read). Not fine: this day's receipts can no longer be checked.", "bad"],
};
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
// Any data value shown as text or used in an attribute: a string or a safe integer as it is, anything else "?".
// String() on an object can throw ({"toString": 0}), and one such value must not blank the whole page.
const str = (v) => (typeof v === "string" ? v : Number.isSafeInteger(v) ? String(v) : "?");
// Label lookups by a value from the data: never through the prototype ("constructor", "toString").
const own = (map, key) => (typeof key === "string" && Object.hasOwn(map, key) ? map[key] : null);
const errLabel = (code) => own(RECEIPT_ERROR, code) || ["nečekaný tvar nebo hodnota", "unexpected shape or value"];
// Why a day fails, in plain words (the codes of overeni-core.js; the technical name follows in the comment).
const PROBLEM = {
  keys: ["data mají nečekaný tvar", "the data has an unexpected shape"], shape: ["data mají nečekaný tvar", "the data has an unexpected shape"],
  v: ["neznámá verze formátu", "an unknown format version"],
  root: ["kód dne nesedí s jeho údaji", "the day code does not match its data"], // root
  prev_root: ["nenavazuje na předchozí den", "it does not follow on from the day before"],
  gap: ["před ním chybí den", "a day is missing before it"], genesis: ["první den nezačíná od nuly", "the first day does not start from zero"],
  text: ["denní soubor se liší od přehledu dní", "the day file differs from the list of days"], // index.json
  receipts: ["některá účtenka nesedí", "a receipt does not match"],
  head: ["kód poslední účtenky nesedí", "the last receipt's code does not match"], // head
  count: ["počet účtenek nesedí", "the number of receipts does not match"],
  paths: ["počet účtenek tříděných AI a pravidly nesedí", "the counts of receipts sorted by the AI and by the rules do not match"],
  versions: ["verze pokynů AI nebo automatizace nesedí", "the versions of the AI instructions or the automation do not match"],
  start_hash: ["kód, od kterého účtenky dne začínají, nesedí", "the code the day's receipts start from does not match"], // start_hash
  date: ["datum nesedí", "the date does not match"],
  early: ["účtenky zmizely dřív než po 7 dnech", "receipts went missing before their 7 days were up"],
  changed: ["server hlásí změnu souboru dne nebo jeho razítka po zapečetění", "the server reports that the day file or its stamp changed after sealing"],
  witness: ["kód dne se liší od kódu, který si pamatuje tento prohlížeč", "the day code differs from the one this browser remembers"],
};

const $ = (id) => document.getElementById(id);

/** An element with attributes (class, text or any attribute) and children (nodes or strings, as text). */
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}
// The two language twins. cs() is a plain span (it looks like the bare Czech text it wraps); en() keeps class "en",
// which only the two-language view (no lang.js, no data-lang) draws violet. enAlt() is an English twin the
// two-language view never showed, because the Czech stood alone there (a link label, the "č." of a number): it shows
// only in the English view. Signs (✓ ✗ ! ○) stay outside the twins, so each language keeps them.
const cs = (...children) => el("span", { lang: "cs" }, ...children);
const en = (...children) => el("span", { class: "en", lang: "en" }, ...children);
const enAlt = (...children) => el("span", { class: "en alt", lang: "en" }, ...children);
// A table cell. On phones the table becomes cards and the header row is hidden, so each cell carries its own label,
// Czech and English, shown only there; the value sits in one div (the cell is a two-column grid on phones).
const cell = (label, ...children) => {
  const [c, english] = Array.isArray(label) ? label : [label, ""];
  return el("td", null, el("span", { class: "lbl" }, cs(c), english ? en(english) : null), el("div", null, ...children));
};
const bi = (c, english) => [cs(c), " ", en(english)];
const pair = ([c, english]) => bi(c, english);
/** A column header, Czech and English (the two-language view puts the English under it, small and violet). */
const th = (c, english) => el("th", { scope: "col" }, cs(c), en(english));
/** "č. 7" and its English twin "No. 7" (the two-language view shows the Czech only, as before). */
const num = (n) => [cs(`č. ${n}`), enAlt(`No. ${n}`)];
/**
 * A collapsed "Technické podrobnosti" box: the hashes, block numbers and technical words that the plain main lines
 * leave out. Each line is [cs, en] (a note) or a node.
 */
const techBox = (...lines) => el("details", { class: "tech" },
  el("summary", null, ...bi("Technické podrobnosti", "Technical details")),
  el("div", null, lines.map((l) => (Array.isArray(l) ? el("p", { class: "note" }, ...pair(l)) : l))));

// The tamper test's <select> options are plain text: an option cannot hold the two language spans. So each option
// keeps both labels and shows the one of the page's language, marked with its lang; without lang.js (no data-lang)
// it shows the two-language label of before. lang.js changes data-lang on a click: the options follow.
const option = (value, c, english, both = `${c} (${english})`) => labelOption(el("option", { value, "data-label-cs": c, "data-label-en": english, "data-label-both": both }));
function labelOption(o) {
  const lang = document.documentElement.getAttribute("data-lang");
  o.textContent = o.getAttribute(lang === "cs" || lang === "en" ? `data-label-${lang}` : "data-label-both");
  if (lang === "cs" || lang === "en") o.setAttribute("lang", lang);
  else o.removeAttribute("lang");
  return o;
}
new MutationObserver(() => { for (const o of document.querySelectorAll("option[data-label-cs]")) labelOption(o); })
  .observe(document.documentElement, { attributes: true, attributeFilter: ["data-lang"] });

const fmtDate = (d) => (typeof d === "string" && d.length >= 10 ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}` : "?");
const fmtTime = (t) => t.slice(11, 19);
const fmtStamp = (iso) => `${fmtDate(iso)} ${iso.slice(11, 16)} UTC`;
// A date or a time standing on its own (a table cell, a heading): "4. 11. 2026" in Czech, "2026-11-04" in English, as
// the English sentences write it ("4. 11." could be read as April 11). The two-language view shows the Czech only.
const isoStamp = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const dateTw = (d) => [cs(fmtDate(d)), enAlt(typeof d === "string" && d.length >= 10 ? d.slice(0, 10) : "?")];
const stampTw = (iso) => [cs(fmtStamp(iso)), enAlt(isoStamp(iso))];
const short = (h) => el("span", { class: "hex", title: typeof h === "string" ? h : null }, typeof h === "string" ? `${h.slice(0, 12)}…` : "?");
const mark = (ok, c, english) => el("span", { class: ok ? "ok" : "bad" }, `${ok ? "✓" : "✗"} `, ...bi(c, english));
// Says which file failed: a failed fetch is never a failed check, so it gets no colour.
const notLoaded = (res) => {
  const day = !!res && res.text === "na";
  const rec = !!res && res.receipts === "na";
  const [c, english] = day && rec ? ["Soubory se nepodařilo načíst", "The files could not be loaded"]
    : day ? ["Denní soubor se nepodařilo načíst", "The day file could not be loaded"]
      : rec ? ["Soubor s účtenkami se nepodařilo načíst", "The receipts file could not be loaded"]
        : ["Nepodařilo se načíst", "Could not load"];
  // "On its own": fetchText takes any status but 200 as not loaded, so a file gone for good (404) shows this as well.
  return el("span", { class: "warn" }, "! ", ...bi(`${c}. Samo o sobě to chybu v účtenkách neznamená; zkuste stránku za chvíli obnovit. Dokud se soubor nenačte, nelze účtenky tohoto dne ověřit.`,
    `${english}. On its own that is not a fault in the receipts; please reload the page in a moment. Until the file loads, this day's receipts cannot be checked.`));
};

// The colours agreed with the owner (4 Nov 2026). Each has a sign and a word, so colour is never the only cue:
// lime "Ověřeno": checks out and the server reports the day anchored in a Bitcoin block, checked against block
// explorers; violet "Čeká": checks out, but the day is not in Bitcoin yet (or its block is not checked yet); red
// "Nesedí": changed or missing after the seal, solid where a link of the chain fails; a red outline "Přerušeno" on a
// receipt that matches itself while the chain around it is broken. Its word became "Nelze potvrdit" (cannot be
// confirmed) in the plain-words pass of 4 Nov 2026, with the owner's OK the same day: "Přerušeno" on an unchanged
// receipt read as if it were broken.
const PILL = {
  ok: ["✓", "Ověřeno", "Verified"], wait: ["○", "Čeká", "Waiting"],
  bad: ["✗", "Nesedí", "Does not match"], after: ["!", "Nelze potvrdit", "Cannot be confirmed"],
};
// The English pill is a twin of the Czech one (same classes apart from "en"); the two-language view draws it as the
// violet word after the Czech pill, without its sign.
function status(kind, why) {
  const [sign, c, english] = PILL[kind];
  return el("span", { class: "status" },
    el("span", { class: `pill pill-${kind}`, lang: "cs" }, `${sign} ${c}`), " ",
    el("span", { class: `pill pill-${kind} en`, lang: "en" }, el("span", { class: "sign" }, `${sign} `), english),
    why ? el("span", { class: "why" }, ...pair(why)) : null);
}
const anchoredIn = (a) => !!a && typeof a === "object" && a.state === "bitcoin" && Number.isSafeInteger(a.block) && a.checked === true;
const rowClass = (kind) => (PILL[kind] ? `st-${kind}` : null);

/**
 * The state of each receipt of day i (corrected after the review of 4 Nov 2026). The anchored day file commits only
 * to the chain's head. So a receipt is backed by it ("bound") only when its own hash, computed from the published
 * hash before it, is its published hash, and every later link up to the head holds as well. Anyone can recompute a
 * prefix from start_hash, so a receipt ahead of a broken link is not backed by anything anchored.
 * - the day and its receipts check out: "fine" (lime or violet by the anchor);
 * - a link that does not hold, or a receipt with a bad field: "break", solid red;
 * - a bound receipt after a break: "after", red outline (unchanged, the chain broke before it);
 * - an intact receipt that is not bound, or any receipt of a day that fails on its own: "unbound", red outline;
 * - the day file did not load: "na", no colour, because a failed fetch is never a failed check. A receipt whose own
 *   link fails is still "break" then: the receipts file did arrive, and its bytes do not match (review, 4 Nov 2026).
 * - the check itself gave no answer for a receipt (it stopped on the file or the day object): "unbound", never
 *   "break", since no link of it was checked. Its why is "unchecked", so its text never says its code matches.
 */
async function receiptMarks(i) {
  const res = page.results.get(i);
  const day = page.days[i];
  const items = res.file.receipts;
  const check = res.check;
  const s = dayState(i);
  if (check.ok && (s.kind === "ok" || s.kind === "wait")) return items.map(() => ({ kind: "fine" }));
  const field = (k) => {
    const r = check.receipts[k];
    return isObj(r) && typeof r.error === "string" ? r.error : null;
  };
  const pub = (k) => (k < 0 ? res.file.start_hash : isObj(items[k]) ? items[k].entry_hash : undefined);
  const self = [];
  for (let k = 0; k < items.length; k++) {
    const e = field(k);
    if (e === "") self.push(true);
    else if (e !== "hash") self.push(false);
    else {
      try {
        self.push((await entryHash(pub(k - 1), items[k].receipt)) === items[k].entry_hash);
      } catch {
        self.push(false);
      }
    }
  }
  const bound = new Array(items.length).fill(false);
  let tail = items.length > 0 && pub(items.length - 1) === day.head;
  for (let k = items.length - 1; k >= 0; k--) {
    tail = tail && self[k];
    bound[k] = tail;
  }
  // The day fails apart from its receipts (day file, chain of days, anchor, early deletion, the server's tripwire or
  // this browser's memory), or no link fails at all (a count or start that differs): no receipt can be confirmed.
  const dayFails = !res.chain.ok || res.text === "bad" || res.early || res.changed || res.witness || mismatchAt(i) || self.every(Boolean);
  const count = check.problems.includes("count");
  const invalid = Number.isSafeInteger(day.invalid) ? day.invalid : 0;
  const nOf = (k) => (isObj(items[k]) && isObj(items[k].receipt) && Number.isSafeInteger(items[k].receipt.n) ? items[k].receipt.n : null);
  return items.map((_, k) => {
    const e = field(k);
    if (e === null) return res.text === "na" ? { kind: "na" } : { kind: "unbound", why: "unchecked" };
    if (e !== "" && e !== "hash") return { kind: "break", error: e };
    if (!self[k]) {
      const prev = k > 0 ? nOf(k - 1) : null;
      const n = nOf(k);
      const gap = prev !== null && n !== null && n > prev + 1 ? [prev + 1, n - 1] : null;
      return { kind: "break", gap, missing: count && invalid === 0, invalid: invalid > 0 };
    }
    if (res.text === "na") return { kind: "na" };
    if (dayFails) return { kind: "unbound", why: "day" };
    return bound[k] ? { kind: "after" } : { kind: "unbound", why: "chain" };
  });
}
const range = ([a, b]) => (a === b ? `č. ${a}` : `č. ${a}–${b}`);
/** The status cell of one receipt: [pill kind or "na", [why cs, why en]], from its mark and its day's state. */
function receiptStatus(m, s) {
  if (!m) return ["bad", ["Účtenku se nepodařilo zkontrolovat.", "The receipt could not be checked."]];
  if (m.kind === "na") return ["na", null];
  if (m.kind === "fine") return [s.kind, s.receiptWhy];
  if (m.kind === "after") return ["after", ["Beze změny, ale některá účtenka před ní nesedí. Proto ji nelze potvrdit.", "Unchanged, but a receipt before it does not match. So it cannot be confirmed."]];
  // Never "looks fine": a receipt ahead of a broken link is backed by nothing anchored, and a forged receipt whose own
  // code was recomputed shows exactly this (review, 4 Nov 2026).
  if (m.kind === "unbound") {
    if (m.why === "unchecked") return ["after", ["Soubor s účtenkami neprošel kontrolou, proto tuto účtenku nešlo zkontrolovat ani potvrdit.", "The receipts file did not pass the check, so this receipt could not be checked or confirmed."]];
    return ["after", m.why === "day"
      ? ["Její kód sedí, ale její den neprošel kontrolou. Proto ji nelze potvrdit.", "Its code matches, but its day did not pass the check. So it cannot be confirmed."]
      : ["Její kód sedí, ale některá pozdější účtenka tohoto dne nesedí. Změněná může být i tato účtenka, proto ji nelze potvrdit.", "Its code matches, but a later receipt of this day does not. This receipt may be the changed one too, so it cannot be confirmed."]];
  }
  if (m.error) {
    const [c, english] = errLabel(m.error);
    return ["bad", [`Nesedí: ${c}.`, `Does not match: ${english}.`]];
  }
  const here = ["Kód nesedí: po zapečetění se změnila tato účtenka, nebo některá před ní.", "The code does not match: this receipt or one before it was changed after sealing."];
  if (!m.gap) return ["bad", here];
  const g = range(m.gap);
  const one = m.gap[0] === m.gap[1];
  const ge = one ? `no. ${m.gap[0]}` : `nos. ${m.gap[0]}–${m.gap[1]}`;
  if (m.missing) return ["bad", [`Kód nesedí: před touto účtenkou chybí ${g}.`, `The code does not match: ${ge} ${one ? "is" : "are"} missing before this receipt.`]];
  if (m.invalid) {
    return ["bad", [`${here[0]} Chybějící ${g} ${one ? "může" : "mohou"} být mezi nezapočítanými účtenkami.`,
      `${here[1]} The missing ${ge} may be among the receipts left out.`]];
  }
  return ["bad", [`Kód nesedí: tato účtenka se po zapečetění změnila, nebo před ní chybí ${g}.`, `The code does not match: this receipt was changed after sealing, or ${ge} ${one ? "is" : "are"} missing before it.`]];
}
const problemText = (codes) => {
  const parts = codes.map((c) => own(PROBLEM, String(c).split(" ")[0]) || PROBLEM.shape);
  const uniq = [...new Map(parts.map((p) => [p[0], p])).values()];
  return [uniq.map((p) => p[0]).join(", "), uniq.map((p) => p[1]).join(", ")];
};
const reasonLabel = (code) => {
  const http = /^http_([1-5][0-9][0-9])$/.exec(code);
  if (http) return [`chyba služby AI (HTTP ${http[1]})`, `AI service error (HTTP ${http[1]})`];
  return own(REASON, code) || REASON.other;
};
// The AI's own name and model read the same in both languages: one unmarked text, no twin.
const sortedBy = (r) => (r.path === "claude"
  ? [`Claude (${str(r.model)})`]
  : bi(`pevná pravidla: ${reasonLabel(r.reason)[0]}`, `fixed rules: ${reasonLabel(r.reason)[1]}`));
const leftOut = (n) => (n === 1 ? ["1 účtenka se nezapočítala", "1 receipt was left out"]
  : [`${n} ${czPlural(n, "účtenka", "účtenky", "účtenek")} ${czPlural(n, "", "se nezapočítaly", "se nezapočítalo")}`, `${n} receipts were left out`]);

/**
 * How many whole days after the end of `date` the block came, when that is more than 3 days (else 0). A day is
 * normally anchored a few hours after midnight UTC; a day sealed again later would get a later block (section 20),
 * so a late block is worth a look. Server-reported, like the whole anchor: the .ots shows the truth.
 */
function lateBlockDays(a, date) {
  if (!isObj(a) || typeof a.block_time !== "string" || typeof date !== "string") return 0;
  const lag = Date.parse(a.block_time) - (Date.parse(`${date}T00:00:00Z`) + 24 * 3600000);
  return Number.isFinite(lag) && lag > 72 * 3600000 ? Math.floor(lag / (24 * 3600000)) : 0;
}

/**
 * The anchor in plain words for the main lines: no block number (anchorTech() has it, in the collapsed boxes). `lime`
 * false keeps a checked anchor uncoloured, for a day that does not pass: lime text there read as a partial all-clear.
 */
function anchorText(a, date, lime = true) {
  const state = a && typeof a === "object" ? a.state : "none";
  if (state === "pending") return el("span", null, ...bi("čeká na zápis do Bitcoinu", "waiting to be recorded in Bitcoin"));
  if (state === "mismatch") return el("span", { class: "bad" }, "✗ ", ...bi("razítko nesedí se zápisem v Bitcoinu", "the stamp does not match the record in Bitcoin"));
  if (state === "bitcoin" && Number.isSafeInteger(a.block)) {
    // Lime only with checked === true, as anchoredIn(): any other value is "not checked yet" (review, 4 Nov 2026).
    const checked = a.checked === true;
    const when = typeof a.block_time === "string" ? fmtDate(a.block_time) : "";
    const c = `zapsáno v Bitcoinu${when ? ` ${when}` : ""}${checked ? "" : " (zápis zatím nezkontrolován)"}`;
    const english = `recorded in Bitcoin${when ? ` on ${a.block_time.slice(0, 10)}` : ""}${checked ? "" : " (record not checked yet)"}`;
    const late = lateBlockDays(a, date);
    return el("span", null, el("span", { class: checked && lime ? "ok" : null }, ...bi(c, english)),
      late ? el("span", { class: "warn why" }, "! ", ...bi(`Do Bitcoinu se den zapsal až ${late} ${czPlural(late, "den", "dny", "dní")} po svém konci, běžně je to za pár hodin. Stejně by vypadal den zapečetěný znovu; důvod může uvést deník serveru.`,
        `The day was recorded in Bitcoin only ${late} ${late === 1 ? "day" : "days"} after it ended; normally it takes a few hours. A day sealed again would look the same; the server journal may give the reason.`)) : null);
  }
  return el("span", { class: "muted" }, ...bi("čeká na razítko", "waiting for a stamp"));
}

/** The anchor with its block number and the technical words, for the "Technické podrobnosti" boxes. */
function anchorTech(a) {
  if (!isObj(a)) return ["zatím bez razítka", "no stamp yet"];
  const when = typeof a.block_time === "string" ? ` (${fmtStamp(a.block_time)})` : "";
  const whenEn = typeof a.block_time === "string" ? ` (${a.block_time.slice(0, 16).replace("T", " ")} UTC)` : "";
  if (a.state === "pending") return ["razítko OpenTimestamps čeká na blok Bitcoinu", "OpenTimestamps stamp waiting for a Bitcoin block"];
  if (a.state === "mismatch") {
    const b = Number.isSafeInteger(a.block) ? ` ${a.block}` : "";
    return [`razítko nesouhlasí s blokem${b} v blockchainu Bitcoinu`, `the stamp does not match block${b} in the Bitcoin blockchain`];
  }
  if (a.state === "bitcoin" && Number.isSafeInteger(a.block)) {
    return a.checked === true
      ? [`blok ${a.block}${when}, porovnáno s blockchainem`, `block ${a.block}${whenEn}, checked against the blockchain`]
      : [`blok ${a.block}${when}, zatím neověřeno`, `block ${a.block}${whenEn}, not checked yet`];
  }
  return ["zatím bez razítka", "no stamp yet"];
}

async function fetchText(url) {
  try {
    const r = await fetch(url, { cache: "no-cache", credentials: "omit", redirect: "error" });
    if (r.status !== 200) return null;
    return await r.text();
  } catch {
    return null;
  }
}
async function fetchJSON(url) {
  const text = await fetchText(url);
  if (text === null) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text), text };
  } catch {
    return { ok: true, value: undefined, text };
  }
}

function setSummary(...children) {
  $("summary").replaceChildren(...children.flat(Infinity).filter(Boolean));
}

// ----- the page

const page = { index: null, days: [], recent: [], files: {}, results: new Map(), witness: null, chain: [] };

async function main() {
  if (!hasSubtle()) {
    setSummary(el("p", { class: "warn" }, "! ", ...bi("Tento prohlížeč neumí spočítat kontrolní kódy, proto kontrolu nelze spustit. Zkuste novější prohlížeč.",
      "This browser cannot compute the check codes, so the check cannot run. Please try a newer browser.")),
    techBox(["Chybí rozhraní crypto.subtle pro výpočet SHA-256.", "The crypto.subtle interface for computing SHA-256 is missing."]));
    return;
  }
  const got = await fetchJSON(`${DATA}index.json`);
  if (!got.ok) {
    setSummary(el("p", { class: "warn" }, "! ", ...bi("Data se nepodařilo načíst. Zkuste stránku obnovit za chvíli.", "The data could not be loaded. Please reload the page in a moment.")));
    return;
  }
  const index = got.value;
  if (!index || typeof index !== "object" || !Array.isArray(index.days)) {
    setSummary(el("p", { class: "bad" }, "✗ ", ...bi("Data mají nečekaný tvar, proto je stránka nemůže zkontrolovat.", "The data has an unexpected shape, so the page cannot check it.")));
    return;
  }
  page.index = index;
  page.days = index.days.map((e) => (e && typeof e === "object" ? e.day : undefined));
  if (index.sample === true) {
    $("banner").replaceChildren(el("div", { class: "banner" }, bannerHead("UKÁZKOVÁ DATA", "SAMPLE DATA"),
      el("span", { class: "banner-text" }, ...bi("Tato data nepocházejí z provozu ukázky, jen předvádějí, jak stránka vypadá.", "This data does not come from the running demo; it only shows what the page looks like."))));
  }
  await safely(() => renderNotices(index), "notices");

  const chain = await checkChain(page.days);
  const recentFrom = Math.max(0, index.days.length - KEEP_DAYS);
  const now = Date.now();
  for (let i = 0; i < index.days.length; i++) {
    const old = i < recentFrom;
    page.results.set(i, {
      chain: chain[i], text: old ? "old" : "na", receipts: old ? "old" : "none", file: null, check: null, marks: null,
      early: false, changed: entryAt(i).intact === false, witness: false,
    });
  }
  // The newest 7 days: the day file must be the index's day byte for byte, the receipts file must chain to its head.
  await Promise.all(index.days.slice(recentFrom).map(async (_, k) => {
    const i = recentFrom + k;
    const day = page.days[i];
    const res = page.results.get(i);
    if (!isObj(day) || typeof day.date !== "string" || (!chain[i].ok && chain[i].problems.includes("keys"))) return;
    const files = isObj(entryAt(i).files) ? entryAt(i).files : {};
    const dayName = fileName("day", day.date, files.day);
    const text = dayName ? await fetchText(DATA + dayName) : null;
    res.text = text === null ? "na" : checkDayText(day, text) ? "ok" : "bad";
    const rname = fileName("receipts", day.date, files.receipts);
    // A receipt leaves the published file 168 hours after its time at the earliest, so nothing of day D may be gone
    // before D 00:00 UTC + 7 days (6 hours of slack for the visitor's clock). Sample data too: the flag comes from the
    // server, so it must not switch this check off (review, 4 Nov 2026); demo-seal --sample writes full files.
    const young = now < Date.parse(`${day.date}T00:00:00Z`) + (168 - 6) * 3600000;
    if (young && Number.isSafeInteger(day.count) && day.count > 0 && !rname) res.early = true;
    if (rname) {
      const f = await fetchJSON(DATA + rname);
      if (!f.ok) res.receipts = "na";
      else {
        res.file = f.value;
        try {
          res.check = await checkReceipts(day, f.value);
        } catch {
          res.check = { ok: false, problems: ["shape"], receipts: [], head: "" };
        }
        res.receipts = res.check.ok ? "ok" : "bad";
        if (young && isObj(f.value) && Number.isSafeInteger(f.value.dropped) && f.value.dropped > 0) res.early = true;
        if (res.check.ok && !res.early) page.files[day.date] = f.value;
      }
    }
  }));
  checkWitness(index);
  page.chain = chain;
  await safely(() => renderJournal(index), "journal");
  await redraw();
  window.addEventListener("hashchange", showFragment);
}

/**
 * A sample-data banner's first line: "UKÁZKOVÁ DATA / SAMPLE DATA" in the two-language view (the slash is CSS), one
 * of the two in the other views. The English is not violet here: it never was.
 */
const bannerHead = (c, english) => el("span", { class: "banner-head" }, cs(c), el("span", { lang: "en" }, english));

/** One section that fails to draw leaves a note in its own box, never a blank page (review, 4 Nov 2026). */
async function safely(draw, boxId) {
  try {
    await draw();
  } catch {
    const box = boxId ? $(boxId) : null;
    if (box) box.replaceChildren(el("p", { class: "note bad" }, "✗ ", ...bi("Tuto část stránky se nepodařilo zobrazit. Ostatní části stránky to nemění.", "This part of the page could not be shown. The other parts of the page are not affected.")));
  }
}

/** The receipt marks (they need every day's state) and every section that depends on the verdicts. */
async function redraw() {
  const index = page.index;
  for (let i = Math.max(0, index.days.length - KEEP_DAYS); i < index.days.length; i++) {
    const res = page.results.get(i);
    if (!res.check || !isObj(res.file) || !Array.isArray(res.file.receipts)) continue;
    try {
      res.marks = await receiptMarks(i);
    } catch {
      res.marks = null;
    }
  }
  await safely(() => renderSummary(index, page.chain), "summary");
  await safely(() => renderDays(index), "days");
  await safely(() => renderReceipts(index), "receipts");
  await safely(() => renderWitness(index), "witness");
  await safely(() => renderTamper(), "tamper");
  await safely(() => showFragment(), null);
}

const entryAt = (i) => (page.index && isObj(page.index.days[i]) ? page.index.days[i] : {});
const anchorAt = (i) => (isObj(entryAt(i).anchor) ? entryAt(i).anchor : null);
const mismatchAt = (i) => {
  const a = anchorAt(i);
  return !!a && a.state === "mismatch";
};

function verdictOf(i) {
  const r = page.results.get(i);
  if (r.changed) return { state: "bad", problems: ["changed"] };
  if (r.witness) return { state: "bad", problems: ["witness"] };
  if (!r.chain.ok) return { state: "bad", problems: r.chain.problems };
  if (r.text === "bad") return { state: "bad", problems: ["text"] };
  if (r.early) return { state: "bad", problems: ["early"] };
  if (r.receipts === "bad") return { state: "bad", problems: r.check.problems };
  if (r.text === "na" || r.receipts === "na") return { state: "na" };
  return { state: r.text === "old" ? "old" : "ok" };
}

/**
 * A day's colour: its verdict, then the server's anchor state ("na" when a file did not load: no colour). receiptWhy
 * is what a matching receipt of that day says.
 */
function dayState(i) {
  const v = verdictOf(i);
  const a = anchorAt(i);
  if (v.state === "bad") {
    const [c, english] = problemText(v.problems);
    return { kind: "bad", why: [`Neprošel kontrolou: ${c}. Na tento den se nelze spolehnout.`, `The day did not pass the check: ${english}. This day cannot be relied on.`] };
  }
  if (a && a.state === "mismatch") {
    return { kind: "bad", why: ["Razítko nesedí se zápisem v Bitcoinu. Na zápis tohoto dne se nelze spolehnout.", "The stamp does not match the Bitcoin record. This day's record cannot be relied on."] };
  }
  if (v.state === "na") return { kind: "na" };
  // Older days have no receipts left (deleted after 7 days): only the day code and its link to the day before count.
  const what = v.state === "old" ? ["Kód dne sedí a den navazuje na předchozí.", "The day code matches and the day follows on from the one before."]
    : ["Beze změny od zapečetění.", "Unchanged since sealing."];
  if (anchoredIn(a)) {
    return {
      kind: "ok", why: [`${what[0]} Den je zapsaný v Bitcoinu. V pořádku.`, `${what[1]} The day is recorded in Bitcoin. All fine.`],
      receiptWhy: ["Beze změny od zapečetění. Den je v Bitcoinu. V pořádku.", "Unchanged since sealing. The day is in Bitcoin. All fine."],
    };
  }
  if (a && a.state === "bitcoin" && Number.isSafeInteger(a.block)) {
    return {
      kind: "wait", unchecked: true,
      why: [`${what[0]} Den je v Bitcoinu, ale zápis zatím nebyl zkontrolován. Zatím v pořádku; podívejte se znovu později.`, `${what[1]} The day is in Bitcoin, but the record is not checked yet. Fine so far; look again later.`],
      receiptWhy: ["Beze změny od zapečetění. Zápis dne v Bitcoinu zatím nebyl zkontrolován.", "Unchanged since sealing. The day's Bitcoin record is not checked yet."],
    };
  }
  // Not "fine": until it is in Bitcoin the day can be sealed again unnoticed (the limits paragraph, section 20).
  return {
    kind: "wait", why: [`${what[0]} Den čeká na zápis do Bitcoinu, obvykle to trvá pár hodin. Do té doby chráněný není; podívejte se znovu později.`, `${what[1]} The day is waiting to be recorded in Bitcoin, which usually takes a few hours. Until then it is not protected; look again later.`],
    receiptWhy: ["Beze změny od zapečetění. Den čeká na zápis do Bitcoinu; podívejte se znovu později.", "Unchanged since sealing. The day is waiting for Bitcoin; look again later."],
  };
}

function renderNotices(index) {
  const lines = [];
  const e = index.last_error;
  const known = isObj(e) ? own(ERRORS, e.code) : null;
  if (known) {
    const when = typeof e.at === "string" ? ` (zapsáno ${fmtStamp(e.at)}${typeof e.date === "string" ? `, týká se dne ${fmtDate(e.date)}` : ""})` : "";
    const whenEn = typeof e.at === "string" ? ` (logged ${isoStamp(e.at)}${typeof e.date === "string" ? `, concerning the day ${str(e.date)}` : ""})` : "";
    lines.push(el("p", { class: "notice alert", role: "note" }, "! ", ...bi(`Zpráva serveru: ${known[0]}${when}`, `Server message: ${known[1]}${whenEn}`)));
  }
  for (const entry of index.days) {
    if (!entry || typeof entry !== "object" || !entry.day) continue;
    const d = fmtDate(entry.day.date);
    if (entry.late === true) {
      lines.push(el("p", { class: "notice alert" }, "! ", ...bi(`Den ${d} se zapečetil se zpožděním, víc než 6 dní po svém konci. Část jeho účtenek už mohla být smazaná, takže v něm nemusí být všechny.`,
        `The day ${str(entry.day.date)} was sealed late, more than 6 days after it ended. Some of its receipts may already have been deleted, so it may not hold them all.`)));
    }
    if (Number.isSafeInteger(entry.late_receipts) && entry.late_receipts > 0) {
      lines.push(el("p", { class: "notice alert" }, "! ", ...bi(`Do dne ${d} přibyly po zapečetění další účtenky (počet: ${entry.late_receipts}). Nepatří do žádného zapečetěného dne, takže je nelze ověřit.`,
        `${entry.late_receipts} more ${entry.late_receipts === 1 ? "receipt" : "receipts"} arrived for the day ${str(entry.day.date)} after it was sealed. They belong to no sealed day, so they cannot be checked.`)));
    }
  }
  $("notices").replaceChildren(...lines);
}

function renderSummary(index, chain) {
  if (!index.days.length) {
    setSummary(el("p", null, ...bi("Zatím tu není žádný zapečetěný den. První den se zapečetí po půlnoci UTC, pak se tu objeví.", "There is no sealed day here yet. The first day is sealed after midnight UTC, and then it appears here.")));
    return;
  }
  const last = entryAt(index.days.length - 1);
  const verdicts = index.days.map((_, i) => verdictOf(i));
  const bad = verdicts.map((v, i) => (v.state === "bad" ? i : -1)).filter((i) => i >= 0);
  const na = verdicts.filter((v) => v.state === "na").length;
  // The anchor state comes from the server's index.json, unchecked here (the page cannot read Bitcoin), but a day
  // the server itself reports as not matching its block must not sit under a ✓.
  const mismatch = index.days.map((_, i) => (mismatchAt(i) ? i : -1)).filter((i) => i >= 0);
  const datesOf = (list) => list.map((i) => (isObj(page.days[i]) ? str(page.days[i].date) : "?"));
  const verdict = [];
  // One date takes the singular in Czech ("Den … neprošel"), several the plural (review, 4 Nov 2026).
  if (bad.length) {
    const dates = datesOf(bad);
    const [c, english] = dates.length === 1
      ? [`Den ${fmtDate(dates[0])} neprošel kontrolou: něco v něm nesedí, takže se na něj nelze spolehnout. Důvod je v tabulce Dny.`,
        `The day ${dates[0]} did not pass the check: something in it does not match, so it cannot be relied on. The reason is in the Days table.`]
      : [`Tyto dny neprošly kontrolou: ${dates.map(fmtDate).join(", ")}. Něco v nich nesedí, takže se na ně nelze spolehnout. Důvod je v tabulce Dny.`,
        `These days did not pass the check: ${dates.join(", ")}. Something in them does not match, so they cannot be relied on. The reason is in the Days table.`];
    verdict.push(el("p", { class: "verdict bad" }, "✗ ", ...bi(c, english)));
  }
  if (mismatch.length) {
    const dates = datesOf(mismatch);
    const [c, english] = dates.length === 1
      ? [`Razítko dne ${fmtDate(dates[0])} nesedí se zápisem v Bitcoinu. Na jeho zápis v Bitcoinu se nelze spolehnout.`,
        `The stamp of the day ${dates[0]} does not match the record in Bitcoin. Its record in Bitcoin cannot be relied on.`]
      : [`Razítka těchto dnů nesedí se zápisem v Bitcoinu: ${dates.map(fmtDate).join(", ")}. Na jejich zápis v Bitcoinu se nelze spolehnout.`,
        `The stamps of these days do not match the record in Bitcoin: ${dates.join(", ")}. Their records in Bitcoin cannot be relied on.`];
    verdict.push(el("p", { class: "verdict bad" }, "✗ ", ...bi(c, english)));
  }
  if (page.witness && page.witness.missing.length) {
    const dates = page.witness.missing;
    const [c, english] = dates.length === 1
      ? [`Tento prohlížeč si pamatuje den ${fmtDate(dates[0])}, který na serveru chybí. Zveřejněné dny se nikdy nemažou, takže to v pořádku není.`,
        `This browser remembers the day ${dates[0]}, which is missing on the server. Published days are never deleted, so this is not fine.`]
      : [`Tento prohlížeč si pamatuje dny, které na serveru chybí: ${dates.map(fmtDate).join(", ")}. Zveřejněné dny se nikdy nemažou, takže to v pořádku není.`,
        `This browser remembers days that are missing on the server: ${dates.join(", ")}. Published days are never deleted, so this is not fine.`];
    verdict.push(el("p", { class: "verdict bad" }, "✗ ", ...bi(c, english)));
  }
  if (na) {
    verdict.push(el("p", { class: "verdict warn" }, "! ", ...bi("Některé soubory se nepodařilo načíst. Samo o sobě to chybu neznamená; zkuste stránku za chvíli obnovit. Dokud se soubory nenačtou, nelze dotčené dny ověřit.",
      "Some files could not be loaded. On its own that is not a fault; please reload the page in a moment. Until the files load, the days concerned cannot be checked.")));
  }
  if (!verdict.length) {
    // Lime only when every day is in Bitcoin as well; otherwise violet, with the days still waiting counted apart
    // from the days already in a block that is not checked yet (review, 4 Nov 2026).
    const states = index.days.map((_, i) => dayState(i));
    const u = states.filter((s) => s.kind === "wait" && s.unchecked).length;
    const p = states.filter((s) => s.kind === "wait" && !s.unchecked).length;
    const dny = (n) => `${n} ${czPlural(n, "den", "dny", "dní")}`;
    const days = (n) => `${n} ${n === 1 ? "day" : "days"}`;
    const waiting = [
      (p ? ` Na zápis do Bitcoinu ještě ${czPlural(p, "čeká", "čekají", "čeká")} ${dny(p)}.` : "")
        + (u ? ` V Bitcoinu ${czPlural(u, "je", "jsou", "je")} ${dny(u)}, ale ${czPlural(u, "jeho zápis zatím nebyl zkontrolován", "jejich zápisy zatím nebyly zkontrolovány", "jejich zápisy zatím nebyly zkontrolovány")}.` : ""),
      (p ? ` ${days(p)} ${p === 1 ? "is" : "are"} still waiting to be recorded in Bitcoin.` : "")
        + (u ? ` ${days(u)} ${u === 1 ? "is" : "are"} in Bitcoin, but ${u === 1 ? "its record is" : "their records are"} not checked yet.` : ""),
    ];
    const w = p + u;
    // A day still waiting for Bitcoin is not protected (limits paragraph), so no "fine" while one waits.
    const next = p ? [" Zatím se nenašla žádná změna. Dokud den není v Bitcoinu, chráněný není; podívejte se znovu později.", " No change has been found so far. Until a day is in Bitcoin, it is not protected; look again later."]
      : w ? [" Zatím v pořádku; podívejte se znovu později.", " Fine so far; look again later."] : [" V pořádku, nic dělat nemusíte.", " All fine, nothing to do."];
    verdict.push(el("p", { class: `verdict ${w ? "wait" : "ok"}` }, `${w ? "○" : "✓"} `, ...bi(`Všechny dny (${index.days.length}) i účtenky z posledních 7 dní prošly kontrolou.${waiting[0]}${next[0]}`,
      `All days (${index.days.length}) and the receipts of the last 7 days passed the check.${waiting[1]}${next[1]}`)));
  }
  // Yesterday (UTC) is sealed from 00:30 UTC, normally at 00:40; from 02:00 UTC on, an older last day means the
  // hourly job has stopped or keeps failing. Not for sample data, whose dates are fixed.
  const expected = shiftDate(new Date(Date.now() - 2 * 3600000).toISOString().slice(0, 10), -1);
  const lastDate = last && last.day && typeof last.day.date === "string" ? last.day.date : null;
  if (index.sample !== true && lastDate && lastDate < expected) {
    verdict.push(el("p", { class: "verdict warn" }, "! ", ...bi(`Pečetění se zpozdilo: poslední zapečetěný den je ${fmtDate(lastDate)}, ale zapečetěný už měl být i den ${fmtDate(expected)}. Novější účtenky proto zatím nelze ověřit; podívejte se znovu později.`,
      `Sealing is late: the last sealed day is ${lastDate}, but the day ${expected} should have been sealed by now as well. So newer receipts cannot be checked yet; look again later.`)));
  }
  const item = (c, english, ...value) => el("div", null, el("b", null, ...bi(c, english)), ...value);
  const lastAnchor = isObj(last.anchor) ? last.anchor : null;
  const [atCs, atEn] = anchorTech(lastAnchor);
  setSummary(
    el("div", { class: "summary" },
      item("Poslední zapečetěný den", "Last sealed day", ...dateTw(last.day && last.day.date), " (UTC)"),
      item("Zápis v Bitcoinu", "Record in Bitcoin", anchorText(last.anchor, isObj(last.day) ? last.day.date : null, dayState(index.days.length - 1).kind === "ok")),
      item("Aktualizováno", "Updated", typeof index.updated === "string" ? stampTw(index.updated) : "?")),
    verdict,
    // The legend's red outline never says "the code matches" on its own: a receipt the check gave no answer for gets
    // it too (receiptMarks, "unchecked").
    el("ul", { class: "legend", "aria-label": "Co znamenají barvy", "data-en-aria-label": "What the colours mean" },
      el("li", null, status("ok"), " ", ...bi("Beze změny od zapečetění a den je zapsaný v Bitcoinu. Zápis hlásí server, který ho porovnal s veřejnými údaji Bitcoinu; nezávisle ho lze ověřit níže. V pořádku, nic dělat nemusíte.",
        "Unchanged since sealing, and the day is recorded in Bitcoin. The record is reported by the server, which checked it against public Bitcoin data; it can be checked independently below. All fine, nothing to do.")),
      el("li", null, status("wait"), " ", ...bi("Beze změny od zapečetění, ale den ještě není v Bitcoinu, nebo jeho zápis zatím nebyl zkontrolován. Do Bitcoinu se den zapisuje obvykle pár hodin po půlnoci UTC; do té doby by ho šlo na serveru zapečetit znovu, aniž by to tato stránka poznala. Podívejte se znovu později.",
        "Unchanged since sealing, but the day is not in Bitcoin yet, or its record is not checked yet. A day is usually recorded in Bitcoin a few hours after midnight UTC; until then it could be sealed again on the server without this page noticing. Look again later.")),
      el("li", null, status("bad"), " ", ...bi("Po zapečetění se něco změnilo nebo chybí, nebo den neprošel kontrolou. Není to v pořádku: na takový záznam se nelze spolehnout.",
        "Something changed or went missing after sealing, or the day did not pass the check. Not fine: such a record cannot be relied on.")),
      el("li", null, status("after"), " ", ...bi("Jiná účtenka téhož dne nesedí, nebo celý den neprošel kontrolou. Proto tuto účtenku nelze potvrdit a nelze se na ni spolehnout, ani když její vlastní kód sedí.",
        "Another receipt of the same day does not match, or the whole day did not pass the check. So this receipt cannot be confirmed or relied on, even if its own code matches.")),
      el("li", null, el("span", { class: "warn" }, "! ", ...bi("Nenačteno", "Not loaded")), " ", ...bi("Soubor se nepodařilo načíst. Samo o sobě to chybu v účtenkách neznamená; zkuste stránku za chvíli obnovit. Dokud se soubor nenačte, nelze účtenky tohoto dne ověřit.",
        "A file could not be loaded. On its own that is not a fault in the receipts; please reload the page in a moment. Until the file loads, this day's receipts cannot be checked."))),
    techBox(
      el("p", { class: "note" }, ...bi("Kód posledního dne (kořen, SHA-256):", "The last day's code (root, SHA-256):"), " ", el("span", { class: "hex" }, str(last.day && last.day.root))),
      [`Ukotvení posledního dne: ${atCs}.`, `The last day's anchor: ${atEn}.`]),
  );
}

function dayRow(i) {
  const entry = entryAt(i);
  const day = isObj(page.days[i]) ? page.days[i] : {};
  const s = dayState(i);
  const res = page.results.get(i);
  const files = isObj(entry.files) ? entry.files : {};
  const dayName = fileName("day", day.date, files.day);
  const otsName = fileName("ots", day.date, files.ots);
  const rName = fileName("receipts", day.date, files.receipts);
  const check = s.kind === "na" ? notLoaded(res) : status(s.kind, s.why);
  const counts = [String(Number.isSafeInteger(day.count) ? day.count : "?")];
  if (Number.isSafeInteger(day.invalid) && day.invalid > 0) {
    counts.push(el("span", { class: "warn count-note" }, ...pair(leftOut(day.invalid))));
  }
  if (day.count > 0 && !rName && !(res && res.early)) counts.push(el("span", { class: "muted count-note" }, ...bi("účtenky smazané po 7 dnech", "receipts deleted after 7 days")));
  const td = cell;
  // The day's code (root) and the block number moved to the "Technické podrobnosti" box under the tables (plain-words
  // pass, 4 Nov 2026); this row keeps what a first-time reader needs.
  return el("tr", { id: typeof day.date === "string" ? `d-${day.date}` : null, class: rowClass(s.kind) },
    td(["Den (UTC)", "Day (UTC)"], el("b", null, ...dateTw(day.date))),
    td(["Účtenky", "Receipts"], ...counts),
    td(["Bitcoin", "Bitcoin"], anchorText(entry.anchor, day.date, s.kind === "ok")),
    td(["Kontrola", "Check"], check),
    // Spaces between the links: the longer plain labels must be able to wrap on a phone (each link itself never breaks).
    td(["Soubory", "Files"], el("span", { class: "files" },
      dayName ? [el("a", { href: DATA + dayName, download: dayName }, cs("soubor dne"), enAlt("day file")), " "] : null,
      otsName ? el("a", { href: DATA + otsName, download: otsName }, cs("razítko .ots"), enAlt(".ots stamp")) : el("span", { class: "muted" }, cs("bez razítka .ots"), enAlt("no .ots stamp")),
      rName ? [" ", el("a", { href: DATA + rName }, cs("účtenky"), enAlt("receipts"))] : null)),
  );
}

function daysTable(indices, caption) {
  return el("table", { class: "cards" },
    el("caption", { class: "muted", style: null }, caption),
    el("thead", null, el("tr", null, th("Den (UTC)", "Day (UTC)"), th("Účtenky", "Receipts"), th("Bitcoin", "Bitcoin"), th("Kontrola", "Check"), th("Soubory", "Files"))),
    el("tbody", null, indices.map((i) => {
      try {
        return dayRow(i);
      } catch {
        return el("tr", { class: "st-bad" }, cell(["Den (UTC)", "Day (UTC)"], "?"), el("td", { colspan: "4" }, status("bad", ["Den se nepodařilo zobrazit, proto ho nelze potvrdit.", "The day could not be shown, so it cannot be confirmed."])));
      }
    })));
}

/** Every day's code (root) and anchor with its block number: what the rows above leave out, folded away. */
function daysTech(indices) {
  const rows = indices.map((i) => {
    try {
      const day = isObj(page.days[i]) ? page.days[i] : {};
      return el("tr", null,
        cell(["Den (UTC)", "Day (UTC)"], ...dateTw(day.date)),
        cell(["Kód dne (kořen)", "Day code (root)"], short(day.root)),
        cell(["Ukotvení", "Anchor"], ...pair(anchorTech(anchorAt(i)))));
    } catch {
      return el("tr", null, cell(["Den (UTC)", "Day (UTC)"], "?"), el("td", { colspan: "2" }, "?"));
    }
  });
  return techBox(
    ["Kód dne je odborně kořen: otisk SHA-256 z údajů dne, který navazuje na kořen předchozího dne. Ukotvení je razítko OpenTimestamps v bloku Bitcoinu. Celý kód je v souboru dne (a v popisku při najetí myší).",
      "Technically, the day code is the root: a SHA-256 hash of the day's data that builds on the previous day's root. The anchor is an OpenTimestamps stamp in a Bitcoin block. The full code is in the day file (and in the tooltip when you hover over it)."],
    el("table", { class: "cards" },
      el("thead", null, el("tr", null, th("Den (UTC)", "Day (UTC)"), th("Kód dne (kořen)", "Day code (root)"), th("Ukotvení", "Anchor"))),
      el("tbody", null, rows)));
}

function renderDays(index) {
  const out = [];
  if (!index.days.length) {
    $("days").replaceChildren(el("p", { class: "muted" }, ...bi("Zatím tu nejsou žádné dny.", "There are no days here yet.")));
    return;
  }
  const all = index.days.map((_, i) => i).reverse();
  const recent = all.slice(0, KEEP_DAYS);
  const older = all.slice(KEEP_DAYS);
  out.push(daysTable(recent, el("span", null, ...bi("Nejnovější den je nahoře. Odkazy ve sloupci Soubory stáhnou soubor dne a jeho razítko.", "The newest day is at the top. The links in the Files column download the day file and its stamp."))));
  if (older.length) {
    // A failing older day must not hide in a closed box: then it opens and says how many fail.
    const failing = older.filter((i) => dayState(i).kind === "bad").length;
    out.push(el("details", { open: failing > 0 },
      el("summary", null, ...bi(`Starší dny (${older.length}): kontroluje se jen kód dne`, `Older days (${older.length}): only the day code is checked`),
        failing ? [" · ", status("bad", [`${failing} ${czPlural(failing, "den neprošel kontrolou", "dny neprošly kontrolou", "dní neprošlo kontrolou")}`, `${failing} ${failing === 1 ? "day" : "days"} did not pass the check`])] : null),
      el("div", null, daysTable(older, el("span", null, ...bi("Účtenky starších dnů už jsou smazané, proto se u nich kontroluje jen kód dne a to, že den navazuje na předchozí.",
        "The receipts of older days are already deleted, so for them only the day code is checked, and that the day follows on from the one before."))))));
  }
  // After the older days' box, so that box stays the first details element of #days.
  out.push(daysTech(all));
  $("days").replaceChildren(...out);
}

const label2 = (map, v) => {
  const l = own(map, v);
  return l ? pair(l) : [str(v)];
};

function receiptRow(date, item, m, s) {
  const r = isObj(item) && isObj(item.receipt) ? item.receipt : {};
  const [kind, why] = receiptStatus(m, s);
  // A known warning in each language (the two-language view puts the English list under the Czech one); a code the
  // page does not know stays as it is.
  const known = Array.isArray(r.checks) ? r.checks.map((c) => own(CHECK, c) || [str(c), str(c)]) : [];
  const flags = known.length ? bi(known.map((l) => l[0]).join(", "), known.map((l) => l[1]).join(", ")) : ["–"];
  const sb = typeof r.path === "string" ? sortedBy(r) : ["?"];
  // Without a valid IČO ARES was never asked, so "no" would claim a lookup that did not happen. Otherwise the receipt
  // records only whether ARES returned the firm (not found and no answer are both "no").
  const noIco = Array.isArray(r.checks) && (r.checks.includes("ico_missing") || r.checks.includes("ico_invalid"));
  const n = Number.isSafeInteger(r.n) ? r.n : "?";
  // The check comes before the technical cell (the receipt's code and the prompt and workflow versions), so on a phone
  // card the verdict is read first and the hashes last (plain-words pass, 4 Nov 2026).
  return el("tr", { "data-key": `${date}-${n}`, class: rowClass(kind) },
    cell(["Číslo", "Number"], el("b", null, ...num(n))),
    cell(["Čas (UTC)", "Time (UTC)"], typeof r.t === "string" ? fmtTime(r.t) : "?"),
    cell(["Třídění", "Sorted by"], ...sb),
    cell(["Druh", "Category"], ...label2(CATEGORY, r.category)),
    cell(["Priorita", "Priority"], ...label2(PRIORITY, r.priority)),
    cell(["Upozornění", "Warnings"], ...flags),
    cell(["Firma v registru ARES", "Company in the ARES register"], ...(noIco ? ["–"] : r.ares_found === true ? bi("ano", "yes") : bi("ne", "no"))),
    cell(["Odpověděl záložní model AI", "A backup AI model answered"], ...(r.fallback === true ? bi("ano", "yes") : bi("ne", "no"))),
    cell(["Kontrola", "Check"], kind === "na"
      ? el("span", { class: "warn" }, "! ", ...bi("Denní soubor se nepodařilo načíst, proto účtenku teď nelze zkontrolovat. Zkuste stránku za chvíli obnovit.", "The day file could not be loaded, so the receipt cannot be checked now. Please reload the page in a moment."))
      : status(kind, why)),
    cell(["Technické údaje", "Technical data"],
      el("span", null, cs("kód"), enAlt("code"), " ", short(isObj(item) ? item.entry_hash : undefined)), el("br"),
      el("span", null, cs("verze pokynů AI"), enAlt("AI instructions version"), " ", r.prompt ? short(r.prompt) : el("span", { class: "muted" }, ...bi("bez volání AI", "no AI call"))), el("br"),
      el("span", null, cs("verze automatizace"), enAlt("automation version"), " ", short(r.workflow))),
  );
}

function receiptsTable(date, file, marks, s) {
  return el("table", { class: "cards" },
    el("thead", null, el("tr", null, th("Č.", "No."), th("Čas (UTC)", "Time (UTC)"), th("Třídění", "Sorted by"), th("Druh", "Category"), th("Priorita", "Priority"), th("Upozornění", "Warnings"), th("Firma v registru ARES", "Company in the ARES register"), th("Záložní model AI", "Backup AI model"), th("Kontrola", "Check"), th("Technické údaje", "Technical data"))),
    el("tbody", null, file.receipts.map((item, k) => receiptRow(date, item, marks ? marks[k] : null, s))));
}

/** The earliest moment a receipt of day `date` may leave the published file: 168 hours after the day's start. */
const keepUntil = (date) => Date.parse(`${date}T00:00:00Z`) + 168 * 3600000;

function receiptsDay(i, res, day) {
  const s = dayState(i);
  const count = Number.isSafeInteger(day.count) ? day.count : null;
  const head = el("summary", null, el("b", null, ...dateTw(day.date)),
    count === null ? " · " : [" · ", cs(`${count} ${czPlural(count, "účtenka", "účtenky", "účtenek")}`), enAlt(`${count} ${count === 1 ? "receipt" : "receipts"}`), " · "],
    s.kind === "na" ? notLoaded(res) : status(s.kind));
  const body = [];
  const file = isObj(res.file) && Array.isArray(res.file.receipts) ? res.file : null;
  if (res.early) {
    const until = new Date(keepUntil(day.date)).toISOString().slice(0, 10);
    body.push(el("p", { class: "note bad" }, "✗ ", ...bi(`Účtenky tohoto dne zmizely dřív, než smějí: žádná se nesmí smazat před ${fmtDate(until)} 0:00 UTC (7 dní). Na účtenky tohoto dne se nelze spolehnout.`,
      `Receipts of this day went missing earlier than allowed: none may be deleted before ${until} 00:00 UTC (7 days). This day's receipts cannot be relied on.`)));
  } else if (file && Number.isSafeInteger(file.dropped) && file.dropped > 0) {
    const n = file.dropped;
    const [c, english] = n === 1
      ? ["Nejstarší účtenka tohoto dne už je smazaná, protože je starší než 7 dní.", "The oldest receipt of this day is already deleted because it is older than 7 days."]
      : [`${n} ${czPlural(n, "", "nejstarší účtenky", "nejstarších účtenek")} tohoto dne už ${czPlural(n, "", "jsou smazané", "je smazaných")}, protože jsou starší než 7 dní.`,
        `The ${n} oldest receipts of this day are already deleted because they are older than 7 days.`];
    body.push(el("p", { class: "note" }, ...bi(`${c} To je v pořádku: zbylé účtenky se kontrolují od kódu poslední smazané.`,
      `${english} That is fine: the remaining receipts are checked from the code of the last deleted one.`)));
  }
  if (res.receipts === "na") {
    body.push(el("p", { class: "note" }, ...bi("Soubor s účtenkami se nepodařilo načíst. Zkuste stránku za chvíli obnovit.", "The receipts file could not be loaded. Please reload the page in a moment.")));
  } else if (file && res.check) {
    if (res.text === "na") {
      body.push(el("p", { class: "note" }, ...bi("Denní soubor se nepodařilo načíst, proto účtenky teď nelze potvrdit. Zkuste stránku za chvíli obnovit. Účtenka, jejíž kód nesedí, je i tak označená červeně.",
        "The day file could not be loaded, so the receipts cannot be confirmed now. Please reload the page in a moment. A receipt whose code does not match is marked red all the same.")));
    }
    if (!res.check.ok) {
      const [c, english] = problemText(res.check.problems);
      body.push(el("p", { class: "note bad" }, "✗ ", ...bi(`Účtenky tohoto dne neprošly kontrolou: ${c}. Na tento den se nelze spolehnout.`, `The receipts of this day did not pass the check: ${english}. This day cannot be relied on.`)));
    } else if (s.kind === "bad") {
      body.push(el("p", { class: "note bad" }, "✗ ", ...bi("Účtenky tohoto dne mezi sebou sedí, ale den jako celek neprošel kontrolou (důvod je v tabulce Dny). Proto je nelze potvrdit.",
        "The receipts of this day match among themselves, but the day as a whole did not pass the check (the reason is in the Days table). So they cannot be confirmed.")));
    }
    body.push(receiptsTable(day.date, file, res.marks, s));
  } else if (res.receipts !== "none") {
    body.push(el("p", { class: "note bad" }, "✗ ", ...bi("Soubor s účtenkami má nečekaný tvar, proto je nelze zkontrolovat.", "The receipts file has an unexpected shape, so the receipts cannot be checked.")));
  }
  return el("details", { id: `r-${day.date}` }, head, el("div", null, body));
}

function renderReceipts(index) {
  const out = [];
  for (let i = index.days.length - 1; i >= Math.max(0, index.days.length - KEEP_DAYS); i--) {
    const res = page.results.get(i);
    const day = page.days[i];
    if (!res || !isObj(day) || (res.receipts === "none" && !res.early)) continue;
    try {
      out.push(receiptsDay(i, res, day));
    } catch {
      out.push(el("p", { class: "note bad" }, "✗ ", ...bi(`Účtenky dne ${fmtDate(day.date)} se nepodařilo zobrazit, proto je nelze potvrdit.`, `The receipts of the day ${str(day.date)} could not be shown, so they cannot be confirmed.`)));
    }
  }
  if (!out.length) out.push(el("p", { class: "muted" }, ...bi("Za posledních 7 dní tu nejsou žádné účtenky. Objeví se, až ukázka uloží nějakou zprávu a den se zapečetí.", "There are no receipts from the last 7 days here. They appear once the demo stores a message and the day is sealed.")));
  $("receipts").replaceChildren(...out);
}

// ----- tamper test
// Reworked on 4 Nov 2026 at the owner's ask, for a visitor who sees it for the first time without any context: three
// numbered steps, a plain verdict after the click ("the forgery shows" and why, in short sentences), a strip of chips
// that shows the chain breaking from the changed receipt to the day's root, and the hashes and tables folded away
// under "Technické podrobnosti".

/** The day the tamper test runs on: the newest of the last 7 days that checks out (lime or violet) with receipts. */
function tamperDay() {
  for (let i = page.days.length - 1; i >= Math.max(0, page.days.length - KEEP_DAYS); i--) {
    const d = page.days[i];
    const f = isObj(d) ? page.files[d.date] : null;
    const kind = dayState(i).kind;
    if (f && Array.isArray(f.receipts) && f.receipts.length > 0 && (kind === "ok" || kind === "wait")) return i;
  }
  return -1;
}

/** Why no recent day can carry the test: "bad" (receipts there, but a day fails), "na" (a file did not load), "none". */
function noTamperDay() {
  let why = "none";
  for (let i = page.days.length - 1; i >= Math.max(0, page.days.length - KEEP_DAYS); i--) {
    const res = page.results.get(i);
    if (!res) continue;
    const has = res.early || res.receipts === "na" || res.receipts === "bad" || (isObj(res.file) && Array.isArray(res.file.receipts) && res.file.receipts.length > 0);
    if (!has) continue;
    const kind = dayState(i).kind;
    if (kind === "bad") return "bad";
    if (kind === "na") why = "na";
  }
  return why;
}

const SIGN = { ok: "✓", wait: "✓", bad: "✗", after: "✗" };
const fieldValue = (field, v) => own(field === "priority" ? PRIORITY : CATEGORY, v) || [str(v), str(v)];
const hex6 = (h) => el("span", { class: "hex", title: typeof h === "string" ? h : null }, typeof h === "string" ? `${h.slice(0, 6)}…` : "?");

/**
 * The chain as chips: each receipt with what it says (category, priority) and its hash, then the day's root, then
 * Bitcoin. After a change the changed receipt shows the old and the new value, and every hash that moved shows the
 * published one → the recomputed one, so the break can be followed link by link. Long runs of receipts in one state
 * fold to their first, a "⋯ N" chip and their last, so a busy day still fits on a phone.
 * o: { items, states, k, field, value, res (the tamper result, null before a change), day, dayKind, btc }.
 */
function chainStrip(o) {
  const { items, states, k, field, value, res, day, dayKind, btc } = o;
  const changed = !!res;
  const hashLine = (published, now) => el("span", { class: "chip-h" }, cs("kód"), enAlt("code"), " ", hex6(published), published === now ? null : [" → ", hex6(now)]);
  // Each line of a chip has a twin per language, with the same tag and classes (the English ones also "en"). The
  // two-language view shows the receipt's number in Czech only and its English values as the small violet line.
  const receiptChip = (x) => {
    const r = items[x].receipt;
    const [ccs, cen] = fieldValue("category", r.category);
    const [pcs, pen] = fieldValue("priority", r.priority);
    let valCs = [`${ccs}, ${pcs}`];
    let valEn = [`${cen}, ${pen}`];
    if (changed && x === k) {
      const [ncs, nen] = fieldValue(field, value);
      if (field === "priority") {
        valCs = [`${ccs}, `, el("b", null, `${pcs} → ${ncs}`)];
        valEn = [`${cen}, `, el("b", null, `${pen} → ${nen}`)];
      } else {
        valCs = [el("b", null, `${ccs} → ${ncs}`), `, ${pcs}`];
        valEn = [el("b", null, `${cen} → ${nen}`), `, ${pen}`];
      }
    }
    const mine = changed && x === k;
    return el("li", { class: `chip chip-${states[x]}` },
      el("span", { class: "chip-n", lang: "cs" }, `č. ${r.n} ${SIGN[states[x]]}`, mine ? el("small", null, " změněná ", el("span", { lang: "en" }, "changed")) : null),
      el("span", { class: "chip-n en alt", lang: "en" }, `No. ${r.n} ${SIGN[states[x]]}`, mine ? el("small", null, " changed") : null),
      el("span", { class: "chip-v", lang: "cs" }, ...valCs),
      el("span", { class: "chip-v en", lang: "en" }, ...valEn),
      hashLine(items[x].entry_hash, changed ? res.receipts[x].computed : items[x].entry_hash));
  };
  const chips = [];
  for (let i = 0; i < states.length;) {
    let j = i;
    while (j + 1 < states.length && states[j + 1] === states[i] && !(changed && (j + 1 === k || i === k))) j++;
    if (j - i + 1 > 4) {
      chips.push(receiptChip(i), el("li", { class: `chip chip-${states[i]} chip-more` }, el("span", { class: "chip-n" }, `⋯ ${j - i - 1}`)), receiptChip(j));
    } else for (let x = i; x <= j; x++) chips.push(receiptChip(x));
    i = j + 1;
  }
  chips.push(el("li", { class: `chip chip-${dayKind} chip-day` },
    el("span", { class: "chip-n", lang: "cs" }, `kód dne ${SIGN[dayKind]}`),
    el("span", { class: "chip-n en", lang: "en" }, "day code", el("span", { class: "sign" }, ` ${SIGN[dayKind]}`)),
    el("span", { class: "chip-h" }, hex6(day.root), changed && res.root !== day.root ? [" → ", hex6(res.root)] : null)));
  chips.push(el("li", { class: `chip chip-btc chip-btc-${btc.kind}` },
    el("span", { class: "chip-n", lang: "cs" }, btc.cs), el("span", { class: "chip-n en", lang: "en" }, btc.en),
    el("span", { class: "chip-h" }, cs(btc.label[0]), enAlt(btc.label[1]), " ", hex6(day.root))));
  // The arrows are items of their own, so they stay in sight when the strip wraps on a phone. Between the changed
  // root and Bitcoin "≠": what Bitcoin holds is the original root.
  const links = [];
  chips.forEach((c, x) => {
    if (x > 0) {
      const neq = changed && x === chips.length - 1;
      links.push(el("li", { class: neq ? "arrow neq" : "arrow", "aria-hidden": "true" }, neq ? "≠" : "→"));
    }
    links.push(c);
  });
  return el("ol", { class: "chain", "aria-label": "Účtenky, kód dne a Bitcoin, propojené kontrolními kódy", "data-en-aria-label": "Receipts, the day code and Bitcoin, linked by check codes" }, links);
}

async function renderTamper() {
  let days = page.days;
  let files = page.files;
  let at = tamperDay();
  const sample = at < 0;
  if (sample) {
    ({ days, files } = await sampleDays());
    at = 0;
  }
  const day = days[at];
  const file = files[day.date];
  const box = $("tamper");
  // What the root is tied to, from the server's index (the sample day has no entry). A day still waiting for Bitcoin
  // can be sealed again on the server and the page would not notice. Once its root is in Bitcoin, directly or inside
  // a later day's file that is, a new seal would get a stamp with a later block (section 20), which shows.
  const anchor = sample ? null : anchorAt(at);
  const fine = sample ? "wait" : dayState(at).kind;
  const inBitcoin = !sample && anchoredIn(anchor);
  const unchecked = !sample && !inBitcoin && isObj(anchor) && anchor.state === "bitcoin" && Number.isSafeInteger(anchor.block);
  // The later days that provably build on this root: each in turn chains onto the one before and checks out. The
  // first that does not ends the run, so an anchored day after a broken link counts for nothing here (review,
  // 4 Nov 2026). `via` is the first day of that run that is in Bitcoin.
  let reach = sample ? days.length - 1 - at : 0;
  let via = -1;
  if (!sample) {
    for (let j = at + 1; j < page.days.length; j++) {
      const kind = dayState(j).kind;
      if (!page.results.get(j).chain.ok || kind === "bad" || kind === "na") break;
      reach += 1;
      if (via < 0 && anchoredIn(anchorAt(j))) via = j;
    }
  }
  let laterIn = 0;
  if (!sample) for (let j = at + 1; j <= at + reach; j++) if (anchoredIn(anchorAt(j))) laterIn += 1;
  const viaDay = !inBitcoin && via >= 0 ? page.days[via] : null;
  const viaBlock = viaDay ? anchorAt(via).block : null;
  // The chip says it in plain words; `tech` (with the block number) goes to "Technické podrobnosti".
  const when = inBitcoin && typeof anchor.block_time === "string" ? fmtDate(anchor.block_time) : "";
  // label: the words before the day code on the Bitcoin chip, Czech and English.
  const btc = sample
    ? { kind: "sample", cs: "Bitcoin (u skutečných dnů)", en: "Bitcoin (for real days)", label: ["kód dne", "day code"], tech: ["vzorová data, v Bitcoinu nejsou", "sample data, not in Bitcoin"] }
    : inBitcoin
      ? {
        kind: "ok", cs: "v Bitcoinu", en: "in Bitcoin", label: [`${when ? `od ${when} · ` : ""}kód dne`, `${when ? `since ${anchor.block_time.slice(0, 10)} · ` : ""}day code`],
        tech: [`blok ${anchor.block}${when ? ` (${when})` : ""}`, `block ${anchor.block}${when ? ` (${anchor.block_time.slice(0, 10)})` : ""}`],
      }
      : viaDay
        ? {
          kind: "ok", cs: "v Bitcoinu", en: "in Bitcoin", label: [`přes den ${fmtDate(viaDay.date)} · kód dne`, `through the day ${viaDay.date} · day code`],
          tech: [`přes denní soubor dne ${fmtDate(viaDay.date)}, blok ${viaBlock}`, `through the day file of ${viaDay.date}, block ${viaBlock}`],
        }
        : unchecked
          ? {
            kind: "wait", cs: "v Bitcoinu (zápis nezkontrolován)", en: "in Bitcoin (record not checked)", label: ["kód dne", "day code"],
            tech: [`blok ${anchor.block}, zatím neověřený`, `block ${anchor.block}, not checked yet`],
          }
          : { kind: "wait", cs: "čeká na Bitcoin", en: "waiting for Bitcoin", label: ["zveřejněný kód dne", "published day code"], tech: ["zatím bez bloku, razítko čeká", "no block yet, the stamp is waiting"] };

  const valueLabel = fieldValue;
  const fieldName = (field) => (field === "priority" ? ["priorita", "priority"] : ["druh", "category"]);
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  // The options are text only: option() keeps both languages and shows the page's (the two-language label as before).
  const pickReceipt = el("select", { id: "t-receipt" }, file.receipts.map((it, k) => {
    const r = it.receipt;
    const [ccs, cen] = valueLabel("category", r.category);
    const [pcs, pen] = valueLabel("priority", r.priority);
    // No "UTC" in the label (the step's label says it): with it the priority, the value step 2 changes, was cut off.
    const c = `č. ${r.n} · ${fmtTime(r.t)} · ${ccs}, ${pcs}`;
    return option(String(k), c, `No. ${r.n} · ${fmtTime(r.t)} · ${cen}, ${pen}`, c);
  }));
  const pickField = el("select", { id: "t-field" }, option("priority", "priorita", "priority"), option("category", "druh", "category"));
  const pickValue = el("select", { id: "t-value" });
  // The English label is not "en" (no violet on a lime button); the two-language view puts it in brackets (CSS).
  const change = el("button", { type: "button", class: "primary", id: "t-change" }, cs("Změnit a přepočítat"), " ", el("span", { lang: "en" }, "Change and recompute"));
  const undo = el("button", { type: "button", id: "t-undo", disabled: true }, cs("Vrátit"), " ", el("span", { lang: "en" }, "Undo"));
  // One short sentence for screen readers; the result itself is not a live region (it is long).
  const live = el("p", { id: "t-live", class: "sr-only", role: "status", "aria-live": "polite" });
  const result = el("div", { id: "t-result" });
  const label = (c, english, control) => el("label", null, el("span", null, ...bi(c, english)), control);
  const step = (n, ...children) => el("li", null, el("span", { class: "step-n", "aria-hidden": "true" }, String(n)), el("div", null, ...children));
  const stepText = (c, english) => el("p", { class: "step-t" }, ...bi(c, english));

  const fillValues = () => {
    const k = Number(pickReceipt.value);
    const field = pickField.value;
    const current = file.receipts[k].receipt[field];
    const options = field === "priority" ? PRIORITIES : CATEGORIES;
    pickValue.replaceChildren(...options.filter((o) => o !== current).map((o) => option(o, ...valueLabel(field, o))));
  };

  /** The verdict card in words a first-time visitor can follow, with the chain strip right under its first lines. */
  const verdict = (changed, k, field, value, strip) => {
    const items = file.receipts;
    if (!changed) {
      return el("div", { class: `t-verdict t-${fine}` },
        el("p", { class: "t-head" }, "✓ ", ...bi("Zatím beze změny", "No change yet")),
        el("p", null, ...bi(`Všechny účtenky dne ${fmtDate(day.date)} sedí s tím, co bylo zveřejněno. Zkuste nahoře některou z nich změnit.`,
          `Every receipt of the day ${day.date} matches what was published. Try changing one of them above.`)),
        strip);
    }
    const r = items[k].receipt;
    const [fcs, fen] = fieldName(field);
    const [ocs, oen] = valueLabel(field, r[field]);
    const [ncs, nen] = valueLabel(field, value);
    const bullets = [];
    const li = (c, english) => el("li", null, ...bi(c, english));
    bullets.push(li(`Z účtenky č. ${r.n} teď vychází jiný kontrolní kód, než jaký byl zveřejněn. Změna je tak hned vidět.`,
      `Receipt no. ${r.n} now gives a different check code from the one that was published. So the change shows at once.`));
    const rest = items.length - 1 - k;
    if (rest === 1) {
      const a = items[k + 1].receipt.n;
      bullets.push(li(`Změnil se i kód další účtenky (č. ${a}), přestože tato účtenka zůstala stejná: kód každé účtenky počítá i s kódem té předchozí.`,
        `The code of the next receipt (no. ${a}) changed too, although that receipt stayed the same: each receipt's code also takes in the code of the one before.`));
    } else if (rest > 1) {
      const a = items[k + 1].receipt.n;
      const b = items[items.length - 1].receipt.n;
      bullets.push(li(`Změnily se i kódy ${rest} dalších účtenek (č. ${a} až ${b}), přestože tyto účtenky zůstaly stejné: kód každé účtenky počítá i s kódem té předchozí.`,
        `The codes of the ${rest} later receipts (nos. ${a} to ${b}) changed too, although those receipts stayed the same: each receipt's code also takes in the code of the one before.`));
    } else {
      bullets.push(li("Je to poslední účtenka dne, takže změna jde rovnou do kódu celého dne.", "It is the day's last receipt, so the change goes straight into the code of the whole day."));
    }
    bullets.push(inBitcoin
      ? li(`Proto nesedí ani kontrolní kód celého dne. Původní kód dne je ${when ? `od ${when} ` : ""}zapsaný v Bitcoinu a tento zápis už změnit nejde.`,
        `So the check code of the whole day does not match either. The original day code has been recorded in Bitcoin${when ? ` since ${anchor.block_time.slice(0, 10)}` : ""}, and that record cannot be changed.`)
      : viaDay
        ? li(`Proto nesedí ani kontrolní kód celého dne. Tento den ještě na Bitcoin čeká, ale jeho původní kód je zapsaný v denním souboru dne ${fmtDate(viaDay.date)}, který už v Bitcoinu je.`,
          `So the check code of the whole day does not match either. This day is still waiting for Bitcoin, but its original code is written in the day file of ${viaDay.date}, which is already in Bitcoin.`)
        : unchecked
          ? li("Proto nesedí ani kontrolní kód celého dne. Podle serveru je původní kód dne v Bitcoinu, ale tento zápis zatím nebyl zkontrolován.",
            "So the check code of the whole day does not match either. According to the server, the original day code is in Bitcoin, but that record has not been checked yet.")
          : sample
          ? li("Proto nesedí ani kontrolní kód celého dne.", "So the check code of the whole day does not match either.")
          : li("Proto nesedí ani kontrolní kód celého dne. Ten je zveřejněný a čeká na zápis do Bitcoinu.",
            "So the check code of the whole day does not match either. That code is published and waiting to be recorded in Bitcoin."));
    // Only the later days that provably build on this one (reach): a day after a broken link does not move with it.
    const moved = changed.later.slice(0, reach).filter((l) => !l.ok).length;
    const inPart = laterIn > 0 ? [`; ${laterIn} z nich už ${czPlural(laterIn, "je", "jsou", "je")} v Bitcoinu`, `; ${laterIn} of them ${laterIn === 1 ? "is" : "are"} already in Bitcoin`] : ["", ""];
    if (moved === 1) {
      bullets.push(li(`Změnil by se i kód dalšího dne, protože navazuje na tento${laterIn ? " a už je v Bitcoinu" : ""}.`,
        `The next day's code would change too, since it builds on this one${laterIn ? " and is already in Bitcoin" : ""}.`));
    } else if (moved > 1) {
      bullets.push(li(`Změnily by se i kódy všech ${moved} dalších dnů, protože každý navazuje na předchozí${inPart[0]}.`,
        `The codes of all ${moved} later days would change too, since each builds on the one before${inPart[1]}.`));
    }
    // Honest about what anchoring does and does not cover (DESIGN-RECEIPTS.md, sections 8 and 20). Even an anchored
    // day can be sealed again; the new seal then gets a stamp with a later block (a later date), and that is what
    // gives it away (review, 4 Nov 2026: the earlier "cannot be hidden" contradicted the limits paragraph).
    const protectedDay = inBitcoin || !!viaDay;
    const forger = sample
      ? ["Skutečné dny se po půlnoci UTC zapisují do Bitcoinu. Kdyby se den potom zapečetil znovu i se změnou, nový zápis by nesl pozdější datum. Podle data zápisu by se tak podvrh dal poznat, i kdyby se přepočítaly všechny kódy.",
        "Real days are recorded in Bitcoin after midnight UTC. If a day were then sealed again with the change, the new record would carry a later date. So the date of the record could give the forgery away, even if every code were recomputed."]
      : inBitcoin
        ? [`Zkrátka: změnu by šlo zakrýt jen tak, že by se přepočítaly všechny kódy a den by se zapečetil znovu. Původní kód dne je ale už v Bitcoinu${when ? ` (od ${when})` : ""}, takže nové zapečetění by dostalo zápis s pozdějším datem. Pozná se to, když datum zápisu ve sloupci Bitcoin nebo na opentimestamps.org porovnáte s datem dne. Kód dne si může zapamatovat i tento prohlížeč (níže).`,
          `In short: the change could only be covered by recomputing every code and sealing the day again. But the original day code is already in Bitcoin${when ? ` (since ${anchor.block_time.slice(0, 10)})` : ""}, so a new seal would get a record with a later date. You can tell by comparing the record's date in the Bitcoin column or on opentimestamps.org with the day's date. This browser can remember the day code too (below).`]
        : viaDay
          ? [`Zkrátka: změnu by šlo zakrýt jen tak, že by se znovu zapečetily všechny dny od tohoto až po ${fmtDate(viaDay.date)}. Ten je ale už v Bitcoinu, takže nový zápis by nesl pozdější datum. Pozná se to, když datum zápisu ve sloupci Bitcoin nebo na opentimestamps.org porovnáte s datem dne.`,
            `In short: the change could only be covered by sealing every day from this one to ${viaDay.date} again. But that day is already in Bitcoin, so a new record would carry a later date. You can tell by comparing the record's date in the Bitcoin column or on opentimestamps.org with the day's date.`]
          : unchecked
            ? ["Zkrátka: změnu by šlo zakrýt jen tak, že by se přepočítaly všechny kódy a den by se zapečetil znovu. Podle serveru je ale kód dne už v Bitcoinu. Tento zápis zatím nebyl zkontrolován; nezávisle ho lze ověřit níže.",
              "In short: the change could only be covered by recomputing every code and sealing the day again. But the server reports that the day code is already in Bitcoin. That record is not checked yet; it can be checked independently below."]
            : ["Pozor: tento den zatím na Bitcoin čeká. Dokud v něm není, šlo by ho na serveru zapečetit znovu i se změněnou účtenkou. Tato stránka by to nepoznala, ledaže si tento prohlížeč kód dne zapamatoval (níže). Jakmile je den v Bitcoinu (obvykle pár hodin po půlnoci UTC), nové zapečetění by neslo pozdější datum a dalo by se poznat podle data zápisu.",
              "Note: this day is still waiting for Bitcoin. Until it is in, it could be sealed again on the server with the changed receipt. This page would not notice unless this browser remembered the day code (below). Once the day is in Bitcoin (usually a few hours after midnight UTC), a new seal would carry a later date, and the record's date would give it away."];
    return el("div", { class: "t-verdict t-bad" },
      el("p", { class: "t-head" }, "✗ ", ...bi("Podvrh se prozradil", "The forgery gave itself away")),
      el("p", { class: "t-change" }, ...bi(`Změna: účtenka č. ${r.n}, ${fcs} „${ocs}“ → „${ncs}“`, `Change: receipt no. ${r.n}, ${fen} “${oen}” → “${nen}”`)),
      strip,
      el("ul", { class: "t-why" }, bullets),
      el("p", { class: protectedDay ? "t-forger" : "t-forger warn" }, ...pair(forger)));
  };

  /** The old table and hash lines, for whoever wants the numbers. */
  const details = (changed, k, field, value) => {
    const items = file.receipts.map((it, i) => (changed && i === k ? { receipt: { ...it.receipt, [field]: value }, entry_hash: it.entry_hash } : it));
    const shown = changed ? field : pickField.value;
    const [fcs, fen] = fieldName(shown);
    const rows = items.map((it, i) => {
      const r = changed ? changed.receipts[i] : { ok: true, computed: it.entry_hash };
      // Solid red on the changed receipt, a red outline on the later ones: they were not touched, only their hashes
      // follow the changed one.
      const kind = r.ok ? fine : i === k ? "bad" : "after";
      const why = r.ok
        ? ["sedí se zveřejněným kódem", "matches the published code"]
        : i === k
          ? ["změněná, nesedí se zveřejněným kódem", "changed, does not match the published code"]
          : [`beze změny, ale její kód se posunul kvůli č. ${file.receipts[k].receipt.n}`, `unchanged, but its code moved because of no. ${file.receipts[k].receipt.n}`];
      return el("tr", { class: rowClass(kind) },
        cell(["Číslo", "Number"], el("b", null, ...num(it.receipt.n))),
        cell(["Čas (UTC)", "Time (UTC)"], fmtTime(it.receipt.t)),
        cell([cap(fcs), cap(fen)], ...pair(valueLabel(shown, it.receipt[shown])), changed && i === k ? el("span", { class: "changed" }, " ← ", ...bi("změněno", "changed")) : null),
        cell(["Přepočtený kód (otisk)", "Recomputed code (hash)"], short(r.computed)),
        cell(["Zveřejněný kód (otisk)", "Published code (hash)"], short(it.entry_hash)),
        cell(["Kontrola", "Check"], status(kind, why)));
    });
    const parts = [el("table", { class: "cards" },
      el("thead", null, el("tr", null, th("Č.", "No."), th("Čas (UTC)", "Time (UTC)"), th(cap(fcs), cap(fen)), th("Přepočtený kód", "Recomputed code"), th("Zveřejněný kód", "Published code"), th("Kontrola", "Check"))),
      el("tbody", null, rows))];
    if (changed) {
      // "zveřejněný" (published) before the published code: a word the two-language view showed in both languages.
      const pub = () => [" · ", ...bi("zveřejněný", "published"), " "];
      parts.push(el("div", { class: "lines" },
        el("p", null, mark(changed.headOk, "Konec řetězu dne (head, kód poslední účtenky)", "The end of the day's chain (head, the last receipt's code)"), " ", short(changed.head), ...pub(), short(day.head)),
        el("p", null, mark(changed.rootOk, `Kořen dne ${fmtDate(day.date)} (kód dne), přepočtený`, `The root of the day ${str(day.date)} (the day code), recomputed`), " ", short(changed.root), ...pub(), short(day.root)),
        changed.later.slice(0, reach).filter((l) => !l.broken).map((l) => el("p", null, mark(l.ok, `Kořen dne ${fmtDate(l.date)} po přestavbě`, `The root of the day ${str(l.date)} after the rebuild`), " ", short(l.root), ...pub(), short(l.published)))));
    }
    return el("details", { class: "t-details" },
      el("summary", null, ...bi("Technické podrobnosti", "Technical details")),
      el("div", null, el("p", { class: "note" }, ...bi("Kontrolní kód je odborně otisk SHA-256. Otisk účtenky je SHA-256 z otisku předchozí účtenky a z účtenky samotné. Kód dne je kořen: SHA-256 z údajů dne bez kořene, tedy počty, verze, otisk poslední účtenky (konec řetězu, head) a kořen předchozího dne (prev_root). Denní soubor obsahuje tytéž údaje i s kořenem a razítko OpenTimestamps se vztahuje k celému souboru.",
        "Technically, a check code is a SHA-256 hash. A receipt's hash is SHA-256 of the previous receipt's hash and the receipt itself. The day code is the root: SHA-256 of the day's data without the root, that is the counts, the versions, the last receipt's hash (the end of the chain, head) and the previous day's root (prev_root). The day file holds the same data plus the root, and the OpenTimestamps stamp covers the whole file.")),
      el("p", { class: "note" }, ...bi(`Ukotvení v Bitcoinu: ${btc.tech[0]}.`, `Anchor in Bitcoin: ${btc.tech[1]}.`)), parts));
  };

  const show = (changed, k, field, value) => {
    const states = file.receipts.map((_, i) => (!changed ? fine : i === k ? "bad" : i > k ? "after" : fine));
    const dayKind = changed ? "bad" : fine;
    const strip = el("div", { class: "t-strip" },
      chainStrip({ items: file.receipts, states, k, field, value, res: changed, day, dayKind, btc }),
      el("p", { class: "note" }, ...bi("✓ sedí · ✗ nesedí · kontrolní kód každé účtenky se počítá z jejího obsahu a z kódu té předchozí",
        "✓ matches · ✗ does not match · each receipt's check code is computed from its content and from the code of the one before")));
    result.replaceChildren(verdict(changed, k, field, value, strip), details(changed, k, field, value));
  };
  // The screen-reader line in the page's language (the hidden twin is not read out).
  const say = (c, english) => live.replaceChildren(...(c ? bi(c, english) : []));
  const reset = (said) => {
    show(null);
    undo.disabled = true;
    say(said ? "Změna vrácena: všechny kódy zase sedí." : "", "Change undone: every code matches again.");
  };

  pickReceipt.addEventListener("change", () => { fillValues(); reset(false); });
  pickField.addEventListener("change", () => { fillValues(); reset(false); });
  pickValue.addEventListener("change", () => reset(false));
  change.addEventListener("click", async () => {
    const k = Number(pickReceipt.value);
    const field = pickField.value;
    const value = pickValue.value;
    change.disabled = true;
    try {
      const res = await tamper(days, files, at, k, field, value);
      show(res, k, field, value);
      const bad = res.receipts.filter((r) => !r.ok).length;
      say(`Podvrh se prozradil: nesedí ${bad} ${czPlural(bad, "kontrolní kód účtenky", "kontrolní kódy účtenek", "kontrolních kódů účtenek")} a kód dne.`,
        `The forgery gave itself away: ${bad} receipt ${bad === 1 ? "code" : "codes"} and the day code do not match.`);
      undo.disabled = false;
    } catch {
      result.replaceChildren(el("p", { class: "note bad" }, "✗ ", ...bi("Přepočet se nepovedl. Zkuste stránku obnovit.", "The recomputation failed. Please reload the page.")));
    }
    change.disabled = false;
  });
  undo.addEventListener("click", () => { reset(true); change.focus(); });

  const why = sample ? noTamperDay() : null;
  const sampleText = (c, english) => el("span", { class: "banner-text" }, ...bi(c, english));
  const where = sample
    ? el("p", { class: "banner" }, bannerHead("Ukázková data", "Sample data"),
      why === "bad"
        ? sampleText(`Účtenky z posledních 7 dní neprošly kontrolou (viz výše), proto zkouška běží na vymyšleném vzorovém dni ${fmtDate(day.date)}.`, `The receipts of the last 7 days did not pass the check (see above), so the test runs on the made-up sample day ${day.date}.`)
        : why === "na"
          ? sampleText(`Některé soubory z posledních 7 dní se nepodařilo načíst, proto zkouška běží na vymyšleném vzorovém dni ${fmtDate(day.date)}.`, `Some files of the last 7 days could not be loaded, so the test runs on the made-up sample day ${day.date}.`)
          : sampleText(`Za posledních 7 dní tu nejsou účtenky, proto zkouška běží na vymyšleném vzorovém dni ${fmtDate(day.date)}.`, `There are no receipts from the last 7 days here, so the test runs on the made-up sample day ${day.date}.`))
    : el("p", { class: "muted" }, ...bi(`Zkouška běží na skutečných účtenkách ze dne ${fmtDate(day.date)} (UTC), nejnovějšího dne, který prošel kontrolou.`, `The test runs on the real receipts of the day ${day.date} (UTC), the newest day that passed the check.`));
  box.replaceChildren(
    where,
    el("ol", { class: "steps" },
      step(1, label("Vyberte účtenku (čas v UTC)", "Pick a receipt (time in UTC)", pickReceipt)),
      step(2, stepText("Vyberte, co v ní změnit", "Pick what to change in it"), el("div", { class: "step-row" }, label("údaj", "field", pickField), label("nová hodnota", "new value", pickValue))),
      step(3, stepText("Nechte stránku vše přepočítat", "Let the page recompute everything"), el("div", { class: "step-row" }, change, undo))),
    live,
    result);
  fillValues();
  show(null);
}

// ----- this browser's memory of the roots (opt-in; DESIGN-RECEIPTS.md, section 8)
// The page can remember each day's root in localStorage, after a click only, and compares on every later visit. It
// never overwrites a remembered root (trust on first use) and never sends anything: a root the server changed later,
// or a remembered day that is gone, then shows here even if the server's own journal says nothing about it.

const MEMORY_KEY = "overeni-roots-v1";
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function readMemory() {
  let raw;
  try {
    raw = window.localStorage.getItem(MEMORY_KEY);
  } catch {
    return { state: "blocked" };
  }
  if (raw === null) return { state: "off" };
  try {
    const v = JSON.parse(raw);
    if (isObj(v) && typeof v.since === "string" && DATE_RE.test(v.since) && isObj(v.roots)
      && Object.entries(v.roots).every(([d, r]) => DATE_RE.test(d) && isHex64(r))) {
      return { state: "on", since: v.since, roots: v.roots };
    }
  } catch {
    // falls through to "corrupt"
  }
  return { state: "corrupt" };
}

function writeMemory(mem) {
  try {
    window.localStorage.setItem(MEMORY_KEY, JSON.stringify({ since: mem.since, roots: mem.roots }));
    return true;
  } catch {
    return false;
  }
}

/**
 * The days to remember: every day with a date and a root that checks out right now (lime or violet). A root the
 * page shows as changed, missing receipts or not loaded is never learned: the memory would otherwise keep a forged
 * root and mark the genuine one red after a restore (review, 4 Nov 2026).
 */
function rememberable() {
  const out = [];
  page.days.forEach((d, i) => {
    if (!isObj(d) || typeof d.date !== "string" || !DATE_RE.test(d.date) || !isHex64(d.root)) return;
    const v = verdictOf(i).state;
    const kind = dayState(i).kind;
    if ((v === "ok" || v === "old") && (kind === "ok" || kind === "wait")) out.push(d);
  });
  return out;
}

function checkWitness(index) {
  const sample = index.sample === true;
  const w = { state: "off", sample, changed: [], missing: [], added: 0, count: 0, since: "" };
  page.witness = w;
  const mem = readMemory();
  w.state = mem.state;
  // Sample data never adds to the memory, but a memory of real days is still compared: the "sample" flag comes from
  // the server and must not switch the comparison off (review, 4 Nov 2026).
  if (mem.state === "off" && sample) w.state = "sample";
  if (mem.state !== "on") return;
  w.since = mem.since;
  const seen = new Set();
  page.days.forEach((d, i) => {
    if (!isObj(d) || typeof d.date !== "string") return;
    seen.add(d.date);
    if (Object.hasOwn(mem.roots, d.date) && mem.roots[d.date] !== d.root) {
      w.changed.push(d.date);
      page.results.get(i).witness = true;
    }
  });
  // Day files are never deleted, so a remembered day that is no longer listed is a change as well.
  w.missing = Object.keys(mem.roots).filter((d) => !seen.has(d)).sort();
  for (const d of sample ? [] : rememberable()) {
    if (!Object.hasOwn(mem.roots, d.date)) {
      mem.roots[d.date] = d.root;
      w.added += 1;
    }
  }
  if (w.added && !writeMemory(mem)) w.added = 0;
  w.count = Object.keys(mem.roots).length;
}

function renderWitness() {
  const box = $("witness");
  const w = page.witness;
  if (!box || !w) return;
  const parts = [
    el("h3", null, cs("Paměť v tomto prohlížeči"), en("Memory in this browser")),
    el("p", null, ...bi("Stránka si může zapamatovat kontrolní kódy dnů, které tu teď vidíte, a při každé další návštěvě je porovnat. Kdyby se zveřejněný den později změnil, uvidíte to, i kdyby to server v deníku neuvedl. Ukládá se jen do tohoto prohlížeče, nic se neodesílá.",
      "The page can remember the check codes of the days you see here now and compare them on every later visit. If a published day changed later, you would see it even if the server did not say so in its journal. It is stored only in this browser; nothing is sent.")),
  ];
  // The English label is not "en" (the button keeps its own colour); the two-language view puts it in brackets (CSS).
  const button = (c, english, id, onClick) => {
    const b = el("button", { type: "button", id }, cs(c), " ", el("span", { lang: "en" }, english));
    b.addEventListener("click", onClick);
    return b;
  };
  const forget = () => button("Zapomenout", "Forget", "w-forget", () => {
    try {
      window.localStorage.removeItem(MEMORY_KEY);
    } catch {
      // nothing stored, nothing to remove
    }
    page.witness = { ...w, state: w.sample ? "sample" : "off", changed: [], missing: [], added: 0, count: 0 };
    // The memory's red marks go with it: every section that used them is drawn again (review, 4 Nov 2026).
    for (const r of page.results.values()) r.witness = false;
    redraw();
  });
  const dates = (list) => list.map(fmtDate).join(", ");
  if (w.state === "sample") {
    parts.push(el("p", { class: "muted" }, ...bi("U ukázkových dat se nic neukládá.", "Nothing is stored for sample data.")));
  } else if (w.state === "blocked") {
    parts.push(el("p", { class: "warn" }, "! ", ...bi("Tento prohlížeč nedovoluje nic uložit (třeba v soukromém okně).", "This browser does not allow storing anything (in a private window, for example).")));
  } else if (w.state === "corrupt") {
    parts.push(el("p", { class: "warn" }, "! ", ...bi("Uložená paměť má nečekaný tvar, proto se nepoužije. Tlačítkem Zapomenout ji smažete.", "The stored memory has an unexpected shape, so it is not used. The Forget button deletes it.")), forget());
  } else if (w.state === "off") {
    // The privacy notice (soukromi.html) quotes this button's label: change both together.
    parts.push(button("Zapamatovat kódy dnů", "Remember the day codes", "w-remember", () => {
      const roots = {};
      for (const d of rememberable()) roots[d.date] = d.root;
      const mem = { since: new Date().toISOString().slice(0, 10), roots };
      if (writeMemory(mem)) page.witness = { ...w, state: "on", since: mem.since, added: 0, count: Object.keys(roots).length };
      else page.witness = { ...w, state: "blocked" };
      renderWitness();
    }));
  } else {
    // One date in the singular, several in the plural (review, 4 Nov 2026).
    if (w.changed.length) {
      const [c, english] = w.changed.length === 1
        ? [`Kód dne ${fmtDate(w.changed[0])} se liší od kódu, který si tento prohlížeč zapamatoval. Zveřejněný den se tedy po zapečetění změnil a na jeho účtenky se nelze spolehnout.`,
          `The code of the day ${w.changed[0]} differs from the one this browser remembered. So the published day changed after sealing, and its receipts cannot be relied on.`]
        : [`Kódy těchto dnů se liší od kódů, které si tento prohlížeč zapamatoval: ${dates(w.changed)}. Zveřejněné dny se tedy po zapečetění změnily a na jejich účtenky se nelze spolehnout.`,
          `The codes of these days differ from the ones this browser remembered: ${w.changed.join(", ")}. So the published days changed after sealing, and their receipts cannot be relied on.`];
      parts.push(el("p", { class: "notice alert bad" }, "✗ ", ...bi(c, english)));
    }
    if (w.missing.length) {
      const [c, english] = w.missing.length === 1
        ? [`Den ${fmtDate(w.missing[0])} si tento prohlížeč pamatuje, ale na serveru chybí. Zveřejněné dny se nikdy nemažou, takže to v pořádku není.`,
          `This browser remembers the day ${w.missing[0]}, but it is missing on the server. Published days are never deleted, so this is not fine.`]
        : [`Tyto dny si tento prohlížeč pamatuje, ale na serveru chybí: ${dates(w.missing)}. Zveřejněné dny se nikdy nemažou, takže to v pořádku není.`,
          `This browser remembers these days, but they are missing on the server: ${w.missing.join(", ")}. Published days are never deleted, so this is not fine.`];
      parts.push(el("p", { class: "notice alert bad" }, "✗ ", ...bi(c, english)));
    }
    if (w.sample) {
      parts.push(el("p", { class: "muted" }, ...bi("Server teď ukazuje ukázková data; z nich se do paměti nic nepřidává.", "The server is showing sample data now; nothing from it is added to the memory.")));
    }
    if (!w.changed.length && !w.missing.length) {
      const n = w.count;
      const added = w.added ? [` Nově přidáno: ${w.added}.`, ` Newly added: ${w.added}.`] : ["", ""];
      parts.push(el("p", { class: "ok" }, "✓ ", ...bi(`Tento prohlížeč si od ${fmtDate(w.since)} pamatuje kód u ${n} ${czPlural(n, "dne", "dnů", "dnů")}; ${n === 1 ? "shoduje se" : "všechny se shodují"}. V pořádku.${added[0]}`,
        `This browser has remembered the code of ${n} ${n === 1 ? "day" : "days"} since ${w.since}; ${n === 1 ? "it matches" : "all of them match"}. All fine.${added[1]}`)));
    }
    parts.push(forget());
  }
  box.replaceChildren(...parts);
}

// ----- the server's journal (index.json "log", DESIGN-RECEIPTS.md section 4.7)

function renderJournal(index) {
  const section = $("journal-section");
  const box = $("journal");
  if (!section || !box) return;
  const log = Array.isArray(index.log) ? index.log.filter(isObj).slice(-100) : [];
  if (!log.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  let bad = 0;
  const rows = log.slice().reverse().map((e) => {
    const j = own(JOURNAL, e.code);
    const tone = j ? j[2] : "warn";
    if (tone === "bad") bad += 1;
    const sign = { ok: "✓", bad: "✗", warn: "!" }[tone] || "·";
    // Both languages inside the tone's colour and sign: the English one looks like the Czech one.
    return el("tr", { class: tone === "bad" ? "st-bad" : null },
      cell(["Kdy", "When"], typeof e.at === "string" && e.at.length >= 16 ? stampTw(e.at) : "?"),
      cell(["Den", "Day"], typeof e.date === "string" ? dateTw(e.date) : "–"),
      cell(["Co se stalo", "What happened"], el("span", { class: tone || null }, `${sign} `,
        ...bi(j ? j[0] : "Nečekaný záznam, kterému stránka nerozumí. Podívejte se, zda tento den v tabulce Dny prošel kontrolou.",
          j ? j[1] : "An unexpected entry the page does not understand. Check whether this day passed the check in the Days table."))));
  });
  const n = log.length;
  box.replaceChildren(
    el("p", { class: "muted" }, ...bi("Deník si vede server: zapisuje do něj, co se zveřejněnými soubory udělal (zapečetění, razítka, zápisy do Bitcoinu a jejich kontrolu, mazání účtenek po 7 dnech), a každou změnu, kterou u nich zjistí. Je to ale záznam téhož serveru: s plným přístupem k serveru lze změnit i deník. Nezávislým důkazem je Bitcoin a paměť ve vašem prohlížeči.",
      "The server keeps this journal: it writes down what it did with the published files (sealing, stamps, records in Bitcoin and their checks, deleting receipts after 7 days) and every change it finds in them. But it is a record of the same server: with full access to the server the journal can be changed too. The independent proof is Bitcoin and the memory in your browser.")),
    el("details", { open: bad > 0 },
      el("summary", null, ...(n === 1 ? bi("Poslední záznam", "The last entry")
        : bi(`${czPlural(n, "Poslední", "Poslední", "Posledních")} ${n} ${czPlural(n, "záznam", "záznamy", "záznamů")}`, `The last ${n} entries`)),
        // Not the day pill ("Nesedí" means nothing for a journal) and not "varování": the yellow "!" rows are the warnings.
        bad ? [" · ", el("span", { class: "bad" }, "✗ ", ...bi(`${bad} ${czPlural(bad, "záznam hlásí", "záznamy hlásí", "záznamů hlásí")} problém: projděte červené řádky`,
          `${bad} ${bad === 1 ? "entry reports" : "entries report"} a problem: go through the red rows`))] : null),
      el("div", null, el("table", { class: "cards" },
        el("thead", null, el("tr", null, th("Kdy", "When"), th("Den", "Day"), th("Co se stalo", "What happened"))),
        el("tbody", null, rows)))));
}

// ----- the result page's link: #u-YYYY-MM-DD-N

function showFragment() {
  const f = parseFragment(location.hash);
  const box = $("notices");
  for (const old of box.querySelectorAll(".fragment")) old.remove();
  for (const hit of document.querySelectorAll("tr.hit")) hit.classList.remove("hit");
  if (!f) return;
  // sign: a ✗ or ! that stands before both languages.
  const say = (c, english, sign = "") => box.prepend(el("p", { class: "notice fragment", role: "status" }, sign, ...bi(c, english)));
  const i = page.days.findIndex((d) => isObj(d) && d.date === f.date);
  const day = i >= 0 ? page.days[i] : null;
  const res = i >= 0 ? page.results.get(i) : null;
  const s = i >= 0 ? dayState(i) : null;
  const rows = document.querySelectorAll(`#receipts tr[data-key="${f.date}-${f.n}"]`);
  if (rows.length) {
    const details = document.getElementById(`r-${f.date}`);
    if (details) details.open = true;
    for (const row of rows) row.classList.add("hit");
    const extra = s && s.kind === "bad"
      ? [" Tento den ale neprošel kontrolou, takže účtenku nelze potvrdit.", " This day did not pass the check, though, so the receipt cannot be confirmed."]
      : s && s.kind === "na" ? [" Denní soubor se ale nepodařilo načíst; zkuste stránku za chvíli obnovit.", " The day file could not be loaded, though; please reload the page in a moment."] : ["", ""];
    say(`Účtenka č. ${f.n} ze dne ${fmtDate(f.date)} je zvýrazněná níže. Její barva ukazuje, jak dopadla kontrola.${extra[0]}`, `Receipt no. ${f.n} of the day ${f.date} is highlighted below. Its colour shows how the check went.${extra[1]}`);
    rows[0].scrollIntoView({ block: "center" });
    return;
  }
  // Index days run oldest first. Dates are UTC, as in the fragment.
  const dates = page.days.map((d) => (isObj(d) && typeof d.date === "string" ? d.date : "")).filter(Boolean);
  const firstDate = dates.length ? dates[0] : null;
  const lastDate = dates.length ? dates[dates.length - 1] : null;
  const yesterday = shiftDate(new Date().toISOString().slice(0, 10), -1);
  // Deleted after 7 days: only once 168 hours have passed since the day began can a receipt of it be gone.
  const gone = Date.now() >= keepUntil(f.date);
  if (!lastDate || f.date > lastDate) {
    if (f.date < yesterday) say("Pečetění se zpozdilo: tento den ještě není zapečetěný. Zkuste to později.", "Sealing is late: this day is not sealed yet. Please try again later.", "! ");
    else say("Tato účtenka se zapečetí po půlnoci UTC. Pak ji tu najdete.", "This receipt will be sealed after midnight UTC. Then you will find it here.");
  } else if (f.date < firstDate) say("Tento den je starší než první zapečetěný den, proto tu není.", "This day is older than the first sealed day, so it is not here.");
  else if (!day) say("Tento den mezi zapečetěnými dny chybí.", "This day is missing from the sealed days.", "✗ ");
  else if (res && res.receipts === "na") say("Účtenky tohoto dne se nepodařilo načíst; zkuste stránku obnovit za chvíli.", "This day's receipts could not be loaded; please reload the page in a moment.", "! ");
  else if (res && res.early) say("Účtenky tohoto dne zmizely dřív, než smějí (7 dní). Na tento den se nelze spolehnout.", "This day's receipts went missing earlier than allowed (7 days). This day cannot be relied on.", "✗ ");
  else if (res && res.receipts === "bad") say("Účtenky tohoto dne neprošly kontrolou.", "This day's receipts did not pass the check.", "✗ ");
  else if (day.count !== 0 && gone && (!res || res.receipts !== "ok" || (isObj(res.file) && res.file.dropped > 0))) {
    say("Účtenky se po 7 dnech mažou a tento den je starší, proto tu účtenka není. To je v pořádku.", "Receipts are deleted after 7 days, and this day is older than that, so the receipt is not here. That is fine.");
  } else {
    const inv = Number.isSafeInteger(day.invalid) && day.invalid > 0 ? day.invalid : 0;
    const hint = inv === 1 ? [" 1 účtenka tohoto dne se nezapočítala; může to být právě ona.", " 1 receipt of this day was left out; it may be that one."]
      : inv > 1 ? [` ${leftOut(inv)[0]}; může to být jedna z nich.`, ` ${leftOut(inv)[1]}; it may be one of them.`] : ["", ""];
    say(`Účtenka č. ${f.n} ze dne ${fmtDate(f.date)} tu není.${hint[0]}`, `Receipt no. ${f.n} of the day ${f.date} is not here.${hint[1]}`);
  }
}

main().catch(() => {
  setSummary(el("p", { class: "bad" }, "✗ ", ...bi("Při kontrole nastala chyba, proto nic nelze potvrdit. Zkuste stránku obnovit.", "The check failed with an error, so nothing can be confirmed. Please reload the page.")));
});
