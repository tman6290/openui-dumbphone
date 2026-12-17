import { describe, expect, it } from "vitest";
import { gsmLength, toGsm7 } from "../src/gsm.js";
import { paginate } from "../src/layout.js";
import { markdownToLines } from "../src/markdown.js";
import { parseDate, parseEntry } from "../src/validate.js";
import { newestInput } from "../src/server.js";

describe("gsm-7", () => {
  it("folds unicode a keypad phone cannot show", () => {
    expect(toGsm7("“Café” — 5 × 3 → 15 🎉 ¥900")).toBe('"Café" - 5 x 3 -> 15 ¥900');
    expect(toGsm7("Tōkyō")).toBe("Tokyo");
  });
  it("counts extension characters twice", () => {
    expect(gsmLength("[x]")).toBe(5);
  });
});

describe("pagination", () => {
  it("splits long text at words and numbers options per page", () => {
    const pages = paginate(
      [{ text: "word ".repeat(80).trim() }, ...Array.from({ length: 11 }, (_, i) => ({ option: `Choice ${i + 1}`, ref: i }))],
      { limit: 160 },
    );
    expect(pages.length).toBeGreaterThan(3);
    for (const p of pages) expect(gsmLength(p.body)).toBeLessThanOrEqual(146);
    expect(pages.flatMap((p) => p.options)).toEqual([...Array(11).keys()]);
    expect(Math.max(...pages.map((p) => p.options.length))).toBeLessThanOrEqual(8);
    expect(pages.map((p) => p.body).join(" ").match(/word/g)!.length).toBe(80);
  });
});

describe("markdown", () => {
  it("reduces markdown to plain lines", () => {
    expect(markdownToLines("# Title\n\nSome **bold** and [a link](http://x.y).\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |")).toEqual([
      "Title", "Some bold and a link.", "- one", "- two", "a | b", "1 | 2",
    ]);
  });
});

describe("entry parsing", () => {
  it("reads keypad dates", () => {
    expect(parseDate("24122026")).toBe("2026-12-24");
    expect(parseDate("1/2/27")).toBe("2027-02-01");
    expect(parseDate("31022027")).toBeNull();
  });
  it("applies OpenUI validation rules", () => {
    const f = { name: "n", label: "N", kind: "text", componentType: "Input", rules: { email: true } } as const;
    expect(parseEntry(f, "nope")).toEqual({ error: "Not an email" });
    expect(parseEntry(f, "a@b.co")).toEqual({ value: "a@b.co" });
  });
});

describe("gateway input", () => {
  it("takes the newest reply out of the cumulative text", () => {
    expect(newestInput("", "1")).toBe("1");
    expect(newestInput("1", "1*2")).toBe("2");
    expect(newestInput("1*2", "1*2*what is 3*4")).toBe("what is 3*4");
    expect(newestInput("1*2", "1*2*#")).toBe("#");
  });
});
