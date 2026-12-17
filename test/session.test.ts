import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import { Session, type Model } from "../src/session.js";
import { gsmLength } from "../src/gsm.js";

const fx = (n: string) => readFileSync(new URL(`../fixtures/${n}.oui`, import.meta.url), "utf8");
const HOME = `root = Stack([TextContent("Ask anything."), Buttons([Button("Plan a weekend"), Button("Split a bill")])])`;

function scripted(replies: string[], seen: any[] = [], chunkMs = 0): Model {
  let i = 0;
  return async (messages, onText) => {
    seen.push(messages.map((m) => ({ ...m })));
    const reply = replies[i++] ?? replies[replies.length - 1];
    for (const line of reply.split(/(?<=\n)/)) {
      if (chunkMs) await new Promise((r) => setTimeout(r, chunkMs));
      onText(line);
    }
  };
}
const make = (replies: string[], seen: any[] = [], chunkMs = 0, deadlineMs = 4500) =>
  new Session({ library: openuiLibrary, model: scripted(replies, seen, chunkMs), home: HOME, deadlineMs });

async function play(s: Session, inputs: (string | null)[]) {
  const out: string[] = [];
  for (const i of inputs) {
    const screen = await s.handle(i);
    expect(gsmLength(screen), screen).toBeLessThanOrEqual(160);
    out.push(screen);
  }
  return out;
}

describe("keypad session", () => {
  it("shows home, then an itinerary as nested menus", async () => {
    const s = make([fx("weekend")]);
    const o = await play(s, [null, "1", "1", "1", "0", "0", "0"]);
    console.log(o.join("\n-----\n"));
    expect(o[0]).toContain("1.Plan a weekend");
    expect(o[1]).toContain("Your weekend");
    expect(o[1]).toContain("1.Saturday");
    expect(o[2]).toContain("Morning market");
    expect(o[3]).toContain("Breakfast at the food stalls");
    expect(o[6]).toContain("Ask anything");
  });

  it("runs a form one field at a time and sends the values", async () => {
    const seen: any[] = [];
    const s = make([fx("bill"), `root = Stack([TextContent("Each pays 33")])`], seen);
    const o = await play(s, [null, "2", "abc", "120", "4", "2", "1"]);
    console.log(o.join("\n-----\n"));
    expect(o[1]).toMatch(/1\/3 Bill total/);
    expect(o[2]).toContain("Numbers only");
    expect(o[4]).toContain("3/3 Tip");
    expect(o[5]).toContain("Bill total: 120");
    expect(o[5]).toContain("Tip: 10%");
    expect(o[6]).toContain("Each pays 33");
    const last = seen[1].at(-1).content;
    expect(last).toContain('"total":"120"');
    expect(last).toContain('"tip":"10"');
  });

  it("sends a partial screen while the model is still writing", async () => {
    const s = make([fx("weekend")], [], 120, 300);
    const first = await s.handle(null);
    const second = await s.handle("1");
    console.log(second);
    expect(first).toContain("Ask anything");
    expect(s.streaming).toBe(true);
    expect(second).toContain("9.More");
    while (s.streaming) await new Promise((r) => setTimeout(r, 50));
    const third = await s.handle("9");
    console.log(third);
    expect(third.length).toBeGreaterThan(10);
  });

  it("treats typed text as a new question", async () => {
    const seen: any[] = [];
    const s = make([`root = Stack([TextContent("42")])`], seen);
    const o = await play(s, [null, "meaning of life"]);
    expect(o[1]).toContain("42");
    expect(seen[0][0].content).toBe("meaning of life");
  });
});
