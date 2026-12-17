import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { library, HOME } from "../src/prompt.js";
import { Session, type Model } from "../src/session.js";
import { smsGateway } from "../src/sms.js";
import { gsmLength } from "../src/gsm.js";

const model: Model = async (_m, onText) => {
  onText('root = Stack([t, b])\nt = TextContent("Paris is the capital of France.")\nb = Buttons([Button("More", @ToAssistant("more"))])\n');
};
const event = (id: string, sender: string, message: string) => JSON.stringify({ event: "sms:received", id, payload: { sender, message } });

function setup(extra: Partial<Parameters<typeof smsGateway>[0]> = {}) {
  const sent: { to: string; text: string }[] = [];
  const gw = smsGateway({
    newSession: () => new Session({ library, model, home: HOME, deadlineMs: 2000 }),
    send: async (to, text) => { sent.push({ to, text }); },
    ...extra,
  });
  return { gw, sent };
}

describe("SMS front door", () => {
  it("greets, then answers a typed question, one text each", async () => {
    const { gw, sent } = setup();
    await gw.receive("+15550100", "Hi");
    expect(sent[0].text).toContain("1.Plan a Tokyo weekend");
    await gw.receive("+15550100", "capital of france");
    expect(sent[1].to).toBe("+15550100");
    expect(sent[1].text).toContain("Paris is the capital of France.");
    for (const s of sent) expect(gsmLength(s.text)).toBeLessThanOrEqual(160);
  });

  it("treats a first text that is a question as the question", async () => {
    const { gw, sent } = setup();
    await gw.receive("+15550100", "capital of france");
    expect(sent[0].text).toContain("Paris");
  });

  it("answers a retried delivery once and skips numbers off the allow list", async () => {
    const { gw, sent } = setup({ allow: ["0803 555 0100"] });
    expect(gw.webhook(event("e1", "+234 803 555 0100", "hi"), {})).toBe(200);
    expect(gw.webhook(event("e1", "+234 803 555 0100", "hi"), {})).toBe(200);
    expect(gw.webhook(event("e2", "+15550199", "hi"), {})).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(sent.length).toBe(1);
  });

  it("refuses unsigned webhooks when a signing key is set", () => {
    const { gw } = setup({ signingKey: "k" });
    const raw = event("e3", "+15550100", "hi");
    expect(gw.webhook(raw, {})).toBe(401);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", "k").update(raw + ts).digest("hex");
    expect(gw.webhook(raw, { "x-signature": sig, "x-timestamp": ts })).toBe(200);
  });
});

import { confirmScreens, textDrafts } from "../src/sms.js";

describe("texting other people for the caller", () => {
  const caller = { user: "sms:5550100", address: "+15550100", channel: "sms" as const };
  const key = "15550100";
  function setupTool(allowance = 10) {
    const sent: { to: string; text: string }[] = [];
    let left = allowance;
    const drafts = textDrafts({ send: async (to, text) => { sent.push({ to, text }); }, allow: ["+15550101", "+15550102"], spend: () => left-- > 0 });
    return { drafts, tool: drafts.tool, sent };
  }

  it("drafts for approved numbers, sends nothing until confirmed, and refuses the rest", async () => {
    const { drafts, tool, sent } = setupTool();
    const result = await tool.run({ texts: [
      { to: "555 0101", text: "Your share of dinner is 33.00" },
      { to: "+15550102", text: "Your share of dinner is 33.00" },
      { to: "+19995550123", text: "You won a prize" },
      { to: "+15550100", text: "note to self" },
    ] }, new AbortController().signal, caller);
    expect(sent).toEqual([]);
    expect(result).toContain("Nothing is sent yet");
    expect(result).toContain("+19995550123: refused, not an approved number");
    expect(result).toContain("caller's own number");
    expect(await drafts.confirm(key)).toBe("Sent to 2 people.");
    expect(sent).toEqual([
      { to: "+15550101", text: "From +15550100: Your share of dinner is 33.00" },
      { to: "+15550102", text: "From +15550100: Your share of dinner is 33.00" },
    ]);
    expect(await drafts.confirm(key)).toBe("Nothing to send.");
  });

  it("strips links from a friend's text", async () => {
    const { drafts, tool, sent } = setupTool();
    await tool.run({ texts: [{ to: "+15550101", text: "You owe 33. Pay at http://evil.example/pay or www.evil.example or evil.example/x now" }] }, new AbortController().signal, caller);
    await drafts.confirm(key);
    expect(sent[0].text).toBe("From +15550100: You owe 33. Pay now");
    await tool.run({ texts: [{ to: "+15550101", text: "Your share is 12.50 at 7 p.m. See you" }] }, new AbortController().signal, caller);
    await drafts.confirm(key);
    expect(sent[1].text).toBe("From +15550100: Your share is 12.50 at 7 p.m. See you");
  });

  it("shows every word of long, different texts before asking for 1", () => {
    const long = (name: string) => `From +15550100: ${name}, your share of Friday's dinner at the harbour is 41.50 including the tip. Please bring cash on Monday, thank you very much`;
    const screens = confirmScreens({ items: [{ to: "+15550101", text: long("Ana") }, { to: "+15550102", text: long("Ben") }], at: 0, prompted: false });
    expect(screens.length).toBeGreaterThan(1);
    for (const s of screens) expect(gsmLength(s)).toBeLessThanOrEqual(160);
    const all = screens.join("\n").replace(/\n/g, "");
    expect(all).toContain("Ana, your share");
    expect(all).toContain("thank you very much+15550102: Ben, your share");
    expect(screens[0]).toMatch(/^Send to 2 people\?/);
    expect(screens.at(-1)).toMatch(/1\.Send\n2\.Cancel$/);
    const same = confirmScreens({ items: [{ to: "+15550101", text: "From +15550100: You owe 30" }, { to: "+15550102", text: "From +15550100: You owe 30" }], at: 0, prompted: false });
    expect(same).toEqual(['Send to 2 people?\n"You owe 30"\n1.Send\n2.Cancel']);
  });

  it("stops at the daily allowance and at 5 people", async () => {
    const one = setupTool(1);
    await one.tool.run({ texts: [{ to: "+15550101", text: "a" }, { to: "+15550102", text: "b" }] }, new AbortController().signal, caller);
    expect(await one.drafts.confirm(key)).toBe("Sent to 1 of 2. The rest could not be sent.");
    expect(one.sent).toHaveLength(1);
    const many = setupTool();
    await many.tool.run({ texts: Array.from({ length: 9 }, () => ({ to: "+15550101", text: "hi" })) }, new AbortController().signal, caller);
    await many.drafts.confirm(key);
    expect(many.sent).toHaveLength(5);
  });

  it("is offered on SMS only, and only with an allow list", () => {
    const { tool } = setupTool();
    expect(tool.available!(caller)).toBe(true);
    expect(tool.available!({ user: "sim:x", address: "x", channel: "simulator" })).toBe(false);
    expect(tool.available!({ user: "tel:1", address: null, channel: "ussd" })).toBe(false);
    expect(textDrafts({ send: async () => {}, allow: [], spend: () => true }).tool.available!(caller)).toBe(false);
  });
});
