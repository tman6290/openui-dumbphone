// Markdown -> plain lines. A keypad screen has one font and no styling.

function inline(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt ? `[${alt}]` : ""))
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, "");
}

/** Turn markdown into an array of plain text lines (one per paragraph, bullet or row). */
export function markdownToLines(md: unknown): string[] {
  if (md === null || md === undefined) return [];
  const text = String(md).replace(/\r\n?/g, "\n");
  const lines: string[] = [];
  let para: string[] = [];
  let inCode = false;
  const flush = () => {
    if (para.length) lines.push(para.join(" "));
    para = [];
  };
  for (const raw of text.split("\n")) {
    if (/^\s*```/.test(raw)) { flush(); inCode = !inCode; continue; }
    if (inCode) { if (raw.trim()) lines.push(raw.trimEnd()); continue; }
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (/^([-*_])\1{2,}$/.test(line)) { flush(); continue; }
    if (/^\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("-")) continue; // table rule
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) { flush(); lines.push(inline(m[1]).replace(/\s*#+$/, "")); continue; }
    if ((m = line.match(/^[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/))) { flush(); lines.push("- " + inline(m[1])); continue; }
    if ((m = line.match(/^(\d+)[.)]\s+(.*)$/))) { flush(); lines.push(`${m[1]}) ${inline(m[2])}`); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { para.push(inline(m[1])); continue; }
    if (line.startsWith("|") && line.endsWith("|")) {
      flush();
      lines.push(line.slice(1, -1).split("|").map((c) => inline(c.trim())).filter(Boolean).join(" | "));
      continue;
    }
    para.push(inline(line));
  }
  flush();
  return lines.map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

export function plain(md: unknown): string {
  return markdownToLines(md).join(" ");
}
