// Items -> pages that fit one USSD screen (160 GSM-7 characters by default).

import { gsmLength, toGsm7 } from "./gsm.js";

export type Item<R> = { text: string } | { option: string; ref: R };

export interface Page<R> {
  body: string;
  /** Option refs by the digit that picks them: options[0] is "1". */
  options: R[];
}

export interface LayoutOpts {
  limit: number;
  /** Room kept free for the "0.Back 9.More" footer. */
  reserve?: number;
}

export const FOOTER_RESERVE = "\n0.Back 9.More".length;
export const MAX_OPTIONS = 8;
const MAX_LABEL = 38;

function clip(label: string, max: number): string {
  const s = toGsm7(label).replace(/\s+/g, " ").trim();
  return gsmLength(s) <= max ? s : s.slice(0, max - 2).trimEnd() + "..";
}

/** Longest prefix of `s` that fits `room`, broken at a word boundary. */
function splitAt(s: string, room: number): [string, string] {
  if (gsmLength(s) <= room) return [s, ""];
  let cut = room;
  while (gsmLength(s.slice(0, cut)) > room) cut--;
  const space = s.lastIndexOf(" ", cut);
  if (space > room * 0.5) cut = space;
  return [s.slice(0, cut).trimEnd(), s.slice(cut).trimStart()];
}

export function paginate<R>(items: Item<R>[], opts: LayoutOpts): Page<R>[] {
  const budget = opts.limit - (opts.reserve ?? FOOTER_RESERVE);
  const pages: Page<R>[] = [];
  let lines: string[] = [], used = 0, options: R[] = [];
  const flush = () => {
    if (lines.length) pages.push({ body: lines.join("\n"), options });
    lines = []; used = 0; options = [];
  };
  const room = () => budget - used - (lines.length ? 1 : 0);
  const push = (line: string) => {
    used += gsmLength(line) + (lines.length ? 1 : 0);
    lines.push(line);
  };

  for (const item of items) {
    if ("option" in item) {
      if (options.length >= MAX_OPTIONS) flush();
      let line = `${options.length + 1}.${clip(item.option, MAX_LABEL)}`;
      if (gsmLength(line) > room()) {
        flush();
        line = `1.${clip(item.option, MAX_LABEL)}`;
      }
      push(line);
      options.push(item.ref);
      continue;
    }
    let rest = toGsm7(item.text).replace(/[ \t]+/g, " ").trim();
    while (rest) {
      if (gsmLength(rest) <= room()) { push(rest); break; }
      // Too long for what is left. Fill the screen when there is real room, else start a new one.
      if (room() >= 40 || !lines.length) {
        const [head, tail] = splitAt(rest, room());
        if (head) push(head);
        rest = tail;
      }
      flush();
    }
  }
  flush();
  return pages.length ? pages : [{ body: "", options: [] }];
}

export function footer(back: boolean, more: boolean): string {
  return [back ? "0.Back" : "", more ? "9.More" : ""].filter(Boolean).join(" ");
}
