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
