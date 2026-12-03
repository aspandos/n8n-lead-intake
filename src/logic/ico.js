// Czech company ID (IČO): 8 digits, the last one a mod-11 check digit over the first seven (weights 8..2).

/**
 * Digits only; older IČOs typed without their leading zeros are padded back to 8. A label pasted with the number
 * ("IČO: 27082440", "IČ 27082440") and the CZ of a company's DIČ (CZ + its IČO) are dropped; a person's DIČ (CZ + a
 * birth number, 9 or 10 digits) stays invalid. Returns "" for no input.
 */
export function cleanIco(value) {
  const digits = String(value ?? "").replace(/\s+/g, "").replace(/^(?:d?i[cč]o?)?[:.]?(?:cz)?/i, "");
  if (digits === "") return "";
  if (!/^\d{1,8}$/.test(digits)) return digits; // left as typed, so the checksum test reports it
  return digits.padStart(8, "0");
}

/** True when `ico` is 8 digits and its check digit matches. */
export function icoChecksumValid(ico) {
  if (!/^\d{8}$/.test(ico)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += Number(ico[i]) * (8 - i);
  const check = (11 - (sum % 11)) % 10;
  return check === Number(ico[7]);
}
