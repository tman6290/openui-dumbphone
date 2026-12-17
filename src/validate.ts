import type { FieldSpec } from "./ir.js";

/** Parse keypad input for a free-entry field. Returns the stored value or a short error. */
export function parseEntry(field: FieldSpec, raw: string): { value: unknown } | { error: string } {
  const input = raw.trim();
  const r = field.rules;
  if (field.kind === "number") {
    const n = Number(input.replace(/,/g, "."));
    if (!input || !isFinite(n)) return { error: "Numbers only" };
    if (typeof r.min === "number" && n < r.min) return { error: `Min ${r.min}` };
    if (typeof r.max === "number" && n > r.max) return { error: `Max ${r.max}` };
    return { value: field.numberAsArray ? [n] : input };
  }
  if (field.kind === "date" || field.kind === "daterange") {
    const iso = parseDate(input);
    return iso ? { value: iso } : { error: "Use DDMMYYYY" };
  }
  if (typeof r.minLength === "number" && input.length < r.minLength) return { error: `Min ${r.minLength} letters` };
  if (typeof r.maxLength === "number" && input.length > r.maxLength) return { error: `Max ${r.maxLength} letters` };
  if (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) return { error: "Not an email" };
  if (r.url && !/^(https?:\/\/)?[\w-]+(\.[\w-]+)+\S*$/i.test(input)) return { error: "Not a link" };
  if (r.pattern) {
    try {
      if (!new RegExp(r.pattern).test(input)) return { error: "Wrong format" };
    } catch { /* a bad pattern from the model must not block the user */ }
  }
  return { value: input };
}

/** 24122026, 24/12/2026, 24-12-26 or 2026-12-24 -> 2026-12-24. Digits-only entry suits a keypad. */
export function parseDate(input: string): string | null {
  let d: number, m: number, y: number;
  let match = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = input.match(/^(\d{1,2})[\/.\- ](\d{1,2})[\/.\- ](\d{2}|\d{4})$/))) [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = input.match(/^(\d{2})(\d{2})(\d{2}|\d{4})$/))) [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else return null;
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
