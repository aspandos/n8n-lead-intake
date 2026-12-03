// Rule-based triage: the fallback when the AI step is off, fails, or returns something unusable.
// Same output shape as the AI step, so everything after it works either way.

export const CATEGORIES = ["poptavka", "reklamace", "dotaz", "spam"];
export const PRIORITIES = ["vysoka", "stredni", "nizka"];
export const LANGUAGES = ["cs", "en", "other"];

/**
 * Lower case, no diacritics, plain apostrophes, single spaces: "Reklamace výrobku" -> "reklamace vyrobku".
 * A Czech keyboard types the apostrophe as ´, so "doesn´t" folds to "doesn't" too.
 */
export function fold(text) {
  return String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[‘’´`ʼ]/g, "'").toLowerCase().replace(/\s+/g, " ");
}

// Keywords are word stems: each must start a word. The whole words below must also end it, so "seoul" is not spam
// and "vada" does not match "vadi" (it bothers).
const WHOLE_WORDS = new Set(["seo", "asap", "vada", "vady", "vadu", "vadou"]);
const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const has = (folded, words) =>
  words.some((w) => new RegExp(`(?:^|[^a-z0-9])${esc(w)}${WHOLE_WORDS.has(w) ? "(?![a-z0-9])" : ""}`).test(folded));

const SPAM_WORDS = [
  "seo", "backlink", "guest post", "crypto", "bitcoin", "forex", "casino", "viagra", "cialis", "loan offer",
  "make money", "investment opportunity", "first page of google", "rank your website", "lead generation services",
  "web design services", "zvyseni navstevnosti", "prvni strance googlu", "nabizime seo", "kryptomen",
];
const COMPLAINT_WORDS = [
  "reklamac", "reklamov", "reklamuj", "vadn", "vada", "vady", "vadu", "vadou", "rozbit", "poskozen", "nefunguj",
  "nefunkcn", "vraceni penez", "vratit penize", "chybn",
  "stiznost", "complaint", "broken", "defect", "damaged", "refund", "not working", "doesn't work", "does not work",
  "faulty",
];
const INQUIRY_WORDS = [
  "poptav", "cenov", "nabidku", "nabidky", "kolik stoji", "kolik by stal", "zajem o", "objedna", "objednav",
  "cenik", "quote", "quotation", "price", "pricing", "how much", "interested in", "place an order", "offer for",
];
// A number with a unit of goods ("10 000 balení", "300 litrů", "50ks") orders something even without an inquiry word.
const QUANTITY = /(?:^|[^a-z0-9])\d+(?: \d{3})* ?(?:ks|kus[a-z]*|baleni|balick[a-z]*|krabic[a-z]*|karton[a-z]*|palet[a-z]*|lahv[a-z]*|litr[a-z]*|l|kg|sud[a-z]*|pcs|pieces|units|boxes|bottles|liters|litres)(?![a-z0-9])/;
const URGENT_WORDS =["urgent", "spech", "co nejdriv", "asap", "jeste dnes", "immediately", "as soon as possible"];

// Common short words. "to" is left out of the English list: it is one of the most common Czech words.
const CZ_WORDS = new Set(["je", "se", "na", "ze", "prosim", "prosime", "dobry", "den", "dekuji", "dekujeme", "bych", "jsem", "mame", "mate", "muzete", "vas", "vam", "pro", "jak", "ktery", "nebo", "potrebujeme", "potrebuji", "pozdravem", "zdravim", "zda", "jestli"]);
const EN_WORDS = new Set(["the", "and", "is", "are", "please", "hello", "hi", "dear", "thank", "thanks", "would", "we", "you", "your", "for", "with", "our", "could", "need", "of", "in", "can", "send", "regards", "best"]);

/** Czech and English evidence in a text: letters only Czech uses (ě š č ř ž ů ť ď ň) count 1, other accents half. */
function languageScore(text) {
  let cz = (text.match(/[ěščřžůťďňĚŠČŘŽŮŤĎŇ]/g) || []).length + (text.match(/[áéíóúýÁÉÍÓÚÝ]/g) || []).length / 2;
  let en = 0;
  for (const w of fold(text).split(/[^a-z']+/)) {
    if (CZ_WORDS.has(w)) cz++;
    if (EN_WORDS.has(w)) en++;
  }
  return { cz, en };
}

/**
 * cs, en or other, from diacritics and common short words. Empty text counts as cs (the form is Czech).
 * Short closing lines ("Best regards, Petr", "René Šťastný", "Děkuji") are often in another language than the
 * message, so they count only when the rest of the text is a tie; a tie that is left goes to cs.
 */
export function detectLanguage(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return "cs";
  const parts = raw.split(/(?<=[.!?])\s+|\n+/).map((p) => p.trim()).filter(Boolean);
  while (parts.length > 1 && parts[parts.length - 1].split(/\s+/).length <= 3) parts.pop();
  for (const part of [parts.join(" "), raw]) {
    const { cz, en } = languageScore(part);
    if (cz !== en) return cz > en ? "cs" : "en";
  }
  return languageScore(raw).cz === 0 ? "other" : "cs";
}

/** The text on one line, cut to `max` characters with an ellipsis. */
export function oneLine(text, max = 160) {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1).trimEnd() + "…" : one;
}

// A period after these does not end a sentence, even before a capital ("Demo s.r.o. Poptáváme" keeps going).
// The single letters cover the spaced forms ("s. r. o.", "v. o. s.").
const ABBREVIATIONS = new Set([
  "s.r.o", "a.s", "v.o.s", "k.s", "z.s", "o.p.s", "z.ú", "s", "r", "o", "v", "spol", "č", "tj", "např", "atd", "apod",
  "resp", "tzv", "cca", "ks", "obj", "tel", "ul", "sv", "p", "pí", "ing", "mgr", "bc", "dr", "judr", "mudr", "phdr",
  "doc", "prof", "mr", "mrs", "ms", "inc", "ltd", "co", "e.g", "i.e", "etc", "vs", "no",
]);

/**
 * One-line summary: the first sentence, at most 160 characters. A sentence ends at . ! or ? followed by a capital
 * letter or the end of the text, so dates ("do 15. prosince"), "č. 123" and firm names ("Alza.cz a.s.") stay whole.
 */
export function firstSentence(text, max = 160) {
  const one = oneLine(text, Infinity);
  if (!one) return "";
  for (const m of one.matchAll(/[.!?](?=\s+\p{Lu}|\s*$)/gu)) {
    // The word before the mark: oneLine leaves single spaces, so the last space before it is where it starts.
    const word = one.slice(one.lastIndexOf(" ", m.index - 1) + 1, m.index).toLowerCase();
    if (m[0] === "." && ABBREVIATIONS.has(word.replace(/^[("„]+/, ""))) continue;
    return oneLine(one.slice(0, m.index + 1), max);
  }
  return oneLine(one, max);
}

const DRAFTS = {
  cs: {
    poptavka: "Dobrý den,\n\nděkujeme za Vaši poptávku. Abychom mohli připravit nabídku, potřebujeme upřesnit rozsah, termín a případně množství. Ozveme se Vám nejpozději do dvou pracovních dnů.\n\nS pozdravem",
    reklamace: "Dobrý den,\n\nmrzí nás, že něco nefunguje, jak má. Reklamaci evidujeme a začínáme ji řešit. Pošlete nám prosím číslo objednávky nebo dokladu a případně fotografii vady.\n\nS pozdravem",
    dotaz: "Dobrý den,\n\nděkujeme za Vaši zprávu. Odpověď připravujeme a ozveme se Vám nejpozději do dvou pracovních dnů.\n\nS pozdravem",
    spam: "",
  },
  en: {
    poptavka: "Hello,\n\nthank you for your inquiry. To prepare a quote we need a few details: the scope, the deadline and, if relevant, the quantity. We will get back to you within two working days.\n\nBest regards",
    reklamace: "Hello,\n\nwe are sorry that something is not working as it should. We have logged your complaint and are looking into it. Please send us your order or invoice number and, if possible, a photo of the fault.\n\nBest regards",
    dotaz: "Hello,\n\nthank you for your message. We are preparing an answer and will get back to you within two working days.\n\nBest regards",
    spam: "",
  },
};

/** Category, priority, summary, language and a reply draft, from keywords and the ARES result. */
export function ruleTriage(lead, ares) {
  const msg = String(lead?.message ?? "");
  const folded = fold(msg);
  // Link starts, so "https://www.example.com" counts once and "[url=http://a][/url][url=http://b]" twice.
  const links = (msg.match(/https?:\/\/(?:www\.)?|www\./gi) || []).length;
  const spamWords = SPAM_WORDS.filter((w) => has(folded, [w])).length;
  // "bez vady" (without a defect) and "žádnou vadu" are not complaints.
  const complaint = has(folded.replace(/(?:^|[^a-z0-9])(?:bez|zadn[a-z]*) vad[a-z]*/g, " "), COMPLAINT_WORDS);
  let spamScore = 0;
  if (spamWords) spamScore += 1 + spamWords;
  if (links >= 3) spamScore += 2;
  else if (links >= 1) spamScore += 1;
  const letters = msg.replace(/[^A-Za-zÀ-ž]/g, "");
  if (letters.length > 20 && letters.replace(/[^A-ZÀ-Þ]/g, "").length / letters.length > 0.6) spamScore += 1;

  // A complaint needs more spam evidence than other text: one spam word ("the crypto wallet you sold me is
  // broken") keeps it a complaint, a spam word plus a link or a second one ("broken links on your website, our
  // SEO team can fix them, http://…") makes it the classic pitch.
  let category;
  if (spamScore >= (complaint ? 3 : 2)) category = "spam";
  else if (complaint) category = "reklamace";
  else if (has(folded, INQUIRY_WORDS) || QUANTITY.test(folded)) category = "poptavka";
  else category = "dotaz";

  const urgent = has(folded, URGENT_WORDS);
  let priority;
  if (category === "spam") priority = "nizka";
  else if (category === "reklamace") priority = "vysoka";
  else if (category === "poptavka") priority = urgent || ares?.status === "found" ? "vysoka" : "stredni";
  else priority = urgent ? "stredni" : "nizka";

  const language = detectLanguage(msg);
  const draftLang = language === "en" ? "en" : "cs";
  return {
    category,
    priority,
    summary: firstSentence(msg) || (draftLang === "en" ? "(no text)" : "(bez textu)"),
    language,
    reply_draft: DRAFTS[draftLang][category],
  };
}
