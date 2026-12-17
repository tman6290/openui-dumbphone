import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import { Session, type Model } from "../src/session.js";
import { gsmLength, toGsm7 } from "../src/gsm.js";

const sink = readFileSync(new URL("../fixtures/kitchen-sink.oui", import.meta.url), "utf8");
const HOME = `root = Stack([Buttons([Button("Go")])])`;
const seen: string[] = [];
const model: Model = async (messages, onText) => {
  seen.push(messages[messages.length - 1].content);
  onText(messages.length === 1 ? sink : `root = Stack([TextContent("Done")])`);
};

/** Walk every screen reachable by digits and collect them. */
async function crawl() {
  const screens = new Map<string, string>();
  const visit = async (path: string[], depth: number) => {
    const s = new Session({ library: openuiLibrary, model, home: HOME });
    let screen = await s.handle(null);
    for (const p of ["1", ...path]) screen = await s.handle(p);
    const key = path.join(">");
    if ([...screens.values()].includes(screen) || depth > 4) return;
    screens.set(key, screen);
    expect(gsmLength(screen), screen).toBeLessThanOrEqual(160);
    expect(toGsm7(screen)).toBe(screen);
    if (s.history.length > 2) return; // an action started a new turn
    for (const m of screen.matchAll(/^(\d)\./gm)) if (m[1] !== "0") await visit([...path, m[1]], depth + 1);
    if (screen.includes("9.More")) await visit([...path, "9"], depth);
  };
  await visit([], 0);
  return screens;
}

describe("standard library on a keypad", () => {
  it("keeps every screen inside 160 GSM-7 characters", async () => {
    const screens = await crawl();
    const all = [...screens.entries()].map(([k, v]) => `[${k}]\n${v}`).join("\n\n");
    console.log(all);
    for (const word of ["Kitchen sink", "Heads up", "Refund policy", "Oct", "Rent", "Python", "Buy milk", "Subtotal", "vegan", "Slide one", "console.log", "cat on a sofa", "Place order", "Plan A", "Basic phone", "Docs"])
      expect(all, word).toContain(word);
    expect(screens.size).toBeGreaterThan(15);
  }, 60000);

  it("walks a long form with every input type", async () => {
    seen.length = 0;
    const s = new Session({ library: openuiLibrary, model, home: HOME });
    const out: string[] = [];
    const go = async (i: string | null) => { const r = await s.handle(i); out.push(`> ${i}\n${r}`); return r; };
    await go(null);
    let screen = await go("1");
    // find the form option by paging
    for (let i = 0; i < 12 && !/\d\.Place order/.test(screen); i++) screen = await go("9");
    const digit = screen.match(/(\d)\.Place order/)![1];
    await go(digit);
    await go("a");              // too short
    await go("Ada");
    await go("#");              // skip email
    await go("2");              // Large
    await go("1"); await go("3"); await go("4"); // toggle cheese, ham, Done
    await go("31022027");       // bad date
    await go("24122026");
    await go("9");              // above max
    await go("4");
    await go("2"); screen = await go("3"); // extras: drink, Done
    console.log(out.join("\n\n"));
    expect(screen).toContain("Name: Ada");
    expect(screen).toContain("Size: Large");
    screen = await go("9");
    screen = await go("1");
    expect(seen[1]).toContain('"name":"Ada"');
    expect(seen[1]).toContain('"date":"2026-12-24"');
    expect(seen[1]).toContain('"cheese":true');
    expect(seen[1]).toContain('"olives":false');
    expect(seen[1]).toContain('"extras":["drink"]');
    expect(seen[1]).toContain('"spice":[4]');
  });
});
