// USSD travels in the GSM 7-bit alphabet. One character outside it forces the whole
// screen into UCS-2 and halves the budget, so everything is folded into GSM-7 first.

const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
// Extension table characters cost two septets each.
const GSM7_EXT = "^{}\\[~]|€";

const BASIC = new Set(GSM7_BASIC);
const EXT = new Set(GSM7_EXT);

const FOLD: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u2032": "'",
  "\u201C": '"', "\u201D": '"', "\u201E": '"', "\u2033": '"',
  "\u2013": "-", "\u2014": "-", "\u2212": "-", "\u2010": "-", "\u2011": "-",
  "\u2026": "...", "\u2022": "-", "\u00B7": "-", "\u25CF": "-", "\u25AA": "-",
  "\u00A0": " ", "\u2009": " ", "\u202F": " ", "\u200B": "", "\uFEFF": "",
  "\u2192": "->", "\u2190": "<-", "\u2191": "^", "\u2193": "v", "\u21D2": "=>",
  "\u00D7": "x", "\u00F7": "/", "\u2264": "<=", "\u2265": ">=", "\u2260": "!=", "\u2248": "~",
  "\u00B0": " deg", "\u2713": "ok", "\u2714": "ok", "\u2717": "x", "\u2605": "*", "\u2606": "*",
  "\u00A9": "(c)", "\u00AE": "(R)", "\u2122": "(TM)", "\u00BD": "1/2", "\u00BC": "1/4", "\u00BE": "3/4",
  "\u20A6": "NGN ", "\u20B9": "INR ", "\u20A9": "KRW ", "\u20BD": "RUB ", "\u00A2": "c", "\u20BF": "BTC ",
  "\t": " ", "`": "'",
};

/** Fold any string into the GSM-7 alphabet. Lossy by design. */
export function toGsm7(input: string): string {
  let out = "";
  for (const ch of input.normalize("NFC")) {
    if (BASIC.has(ch) || EXT.has(ch)) { out += ch; continue; }
    const folded = FOLD[ch];
    if (folded !== undefined) { out += folded; continue; }
    // Strip accents the alphabet lacks (ô -> o), keep the base letter.
    const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (base && [...base].every((c) => BASIC.has(c))) { out += base; continue; }
    // Emoji, CJK and other symbols have no keypad form: drop them.
  }
  return out.replace(/[ ]{2,}/g, " ").replace(/ +\n/g, "\n").replace(/\r/g, "");
}

/** Length in GSM-7 septets, which is what the network counts. */
export function gsmLength(s: string): number {
  let n = 0;
  for (const ch of s) n += EXT.has(ch) ? 2 : 1;
  return n;
}
