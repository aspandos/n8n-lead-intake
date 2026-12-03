import { cleanIco, icoChecksumValid } from "./ico.js";

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
// RFC 5321. A longer address is dropped, never cut: a cut one could be someone else's.
const MAX_EMAIL = 254;
const MAX_MESSAGE = 5000;
// The IČO field is free text on the form. Cleaned (spaces and label dropped), a real IČO is 8 digits; anything else
// is kept as typed for the checksum flag and, uncut, would be stored twice (the lead and the team summary), so a
// flood of long ones could fill the tables. The cut comes after the cleaning, so spaces cannot push digits out.
const MAX_ICO = 32;

/**
 * One inquiry from the form (or the test webhook) in a fixed shape. Never throws: problems become `errors`
 * (the lead cannot be processed) or `flags` (it is processed, but the team should know).
 * Field names follow the form: name, email, ico, message, consent. `contact: false` is the public demo's form,
 * which asks for no name or e-mail: then neither is required or flagged, and an empty message is an error.
 */
export function normalizeLead(raw, receivedAt, { contact = true } = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const text = (v) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
  const lead = {
    receivedAt: receivedAt || new Date().toISOString(),
    name: text(src.name).replace(/\s+/g, " ").slice(0, 120),
    email: text(src.email).toLowerCase(),
    ico: cleanIco(text(src.ico)).slice(0, MAX_ICO),
    message: text(src.message).slice(0, MAX_MESSAGE),
    consent: src.consent === true || src.consent === "true" || src.consent === "on" ||
      (Array.isArray(src.consent) && src.consent.length > 0),
  };
  const errors = [];
  const flags = [];
  if (contact) {
    if (!lead.email) errors.push("email_missing");
    else if (lead.email.length > MAX_EMAIL || !EMAIL.test(lead.email)) {
      // Kept for the team, flagged, and never confirmed to (the owner's call, 3 Nov 2026): a typo such as
      // "jana@seznam" still reaches someone who can call or fix it. An address too long to be real is not stored.
      flags.push("email_invalid");
      if (lead.email.length > MAX_EMAIL) lead.email = "";
    }
  } else {
    lead.name = "";
    lead.email = "";
  }
  if (!lead.consent) errors.push("consent_missing");
  if (contact && !lead.name) flags.push("name_missing");
  if (!lead.message) {
    if (contact) flags.push("message_empty");
    else errors.push("message_missing");
  }
  if (text(src.message).length > MAX_MESSAGE) flags.push("message_truncated");
  if (!lead.ico) flags.push("ico_missing");
  else if (!icoChecksumValid(lead.ico)) flags.push("ico_invalid");
  return { lead, errors, flags, aresNeeded: !!lead.ico && icoChecksumValid(lead.ico) };
}
