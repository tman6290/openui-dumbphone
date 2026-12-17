import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent } from "../src/agent.js";
import { openAiCompatible } from "../src/llm.js";
import { createApp } from "../src/server.js";
import type { CallerContext, Model } from "../src/session.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 17, 12, 0); // 12:00 UTC, 13:00 in Lagos
const sms: CallerContext = { user: "sms:5550100", address: "+15550100", channel: "sms" };
const ANSWER = 'root = Stack([t])\nt = TextContent("Sunny, 21C.")\n';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("agent: schedule", () => {
  it("sends a note after the minutes asked for, once", () => {
    let now = T0;
    const agent = new Agent({ now: () => now, timeZone: "Africa/Lagos" });
    expect(agent.schedule(sms, { kind: "note", text: "Take tablets", in_minutes: 20 })).toContain("13:20");
    now += 19 * MIN; expect(agent.takeDue()).toEqual([]);
    now += MIN;
    const due = agent.takeDue();
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ kind: "note", text: "Take tablets", address: "+15550100" });
    expect(agent.takeDue()).toEqual([]);
    expect(agent.jobsOf(sms.user!)).toEqual([]);
  });

  it("reads a clock time in the callers' zone and repeats a daily job", () => {
    let now = T0;
    const agent = new Agent({ now: () => now, timeZone: "Africa/Lagos" });
    expect(agent.schedule(sms, { kind: "question", text: "Weather in Lisbon today", at_time: "07:00", repeat_daily: true })).toContain("07:00");
    expect(agent.jobsOf(sms.user!)[0].due).toBe(Date.UTC(2026, 11, 18, 6, 0));
    now = Date.UTC(2026, 11, 18, 6, 0, 30);
    expect(agent.takeDue()).toHaveLength(1);
    expect(agent.jobsOf(sms.user!)[0].due).toBe(Date.UTC(2026, 11, 19, 6, 0));
    for (let i = 0; i < 20; i++) { now += 24 * 60 * MIN; agent.takeDue(); }
    expect(agent.jobsOf(sms.user!)).toEqual([]);
  });

  it("refuses bad input, a line that cannot be texted, and a sixth item", () => {
    const agent = new Agent({ now: () => T0 });
    expect(agent.schedule(sms, { kind: "note", text: "", in_minutes: 5 })).toMatch(/Nothing to send/);
    expect(agent.schedule(sms, { kind: "note", text: "x" })).toMatch(/No valid time/);
    expect(agent.schedule(sms, { kind: "note", text: "x", at_time: "25:00" })).toMatch(/No valid time/);
    expect(agent.schedule({ user: "tel:1", address: null, channel: "ussd" }, { kind: "note", text: "x", in_minutes: 5 })).toMatch(/cannot receive/);
    for (let i = 0; i < 5; i++) expect(agent.schedule(sms, { kind: "note", text: "n" + i, in_minutes: 5 })).toMatch(/Scheduled/);
    expect(agent.schedule(sms, { kind: "note", text: "one more", in_minutes: 5 })).toMatch(/already has 5/);
    const id = agent.jobsOf(sms.user!)[0].id;
    expect(agent.cancel({ ...sms, user: "sms:other" }, id)).toMatch(/No such item/);
    expect(agent.cancel(sms, id)).toBe("Cancelled.");
    expect(agent.list(sms).split("\n")).toHaveLength(4);
  });
});

describe("agent: memory", () => {
  it("keeps facts per caller, across a restart, and forgets on request", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const file = join(dir, "agent.json");
    try {
      const a = new Agent({ file, now: () => T0, timeZone: "Africa/Lagos" });
      a.remember(sms, "Lives in Lisbon");
      a.remember(sms, "Lives in Lisbon");
      a.schedule(sms, { kind: "note", text: "Call mum", in_minutes: 30 });
      const b = new Agent({ file, now: () => T0, timeZone: "Africa/Lagos" });
      expect(b.factsOf(sms.user)).toEqual(["Lives in Lisbon"]);
      expect(b.factsOf("sms:other")).toEqual([]);
      expect(b.jobsOf(sms.user!)).toHaveLength(1);
      expect(b.briefing(sms)).toContain("Lives in Lisbon");
      expect(b.briefing(sms)).toMatch(/Thu,? 17 Dec 2026, 13:00/);
      b.forget(sms);
      expect(new Agent({ file }).factsOf(sms.user)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("agent: tools reach the model with the caller attached", () => {
  afterEach(() => vi.unstubAllGlobals());
  const sse = (events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 });

  it("offers scheduling on SMS only, runs it for that caller, and falls back to the second model", async () => {
    const agent = new Agent({ now: () => T0, timeZone: "Africa/Lagos" });
    const seen: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      seen.push(body);
      if (body.model === "strong") return new Response("quota", { status: 429 });
      if (body.messages.at(-1).role === "tool") return sse([{ choices: [{ delta: { content: ANSWER } }] }]);
      return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "schedule", arguments: JSON.stringify({ kind: "note", text: "Take tablets", in_minutes: 20 }) } }] } }] }]);
    });
    const model = openAiCompatible({ baseUrl: "http://m.test", apiKey: "k", model: "strong", fallbacks: [{ model: "fast" }], system: (who) => agent.briefing(who), tools: agent.tools() });
    await model([{ role: "user", content: "remind me in 20 minutes to take tablets" }], () => {}, new AbortController().signal, undefined, sms);
    expect(seen.map((b) => b.model)).toEqual(["strong", "fast", "fast"]);
    expect(seen[1].tools.map((t: any) => t.function.name)).toContain("schedule");
    expect(seen[1].messages[0].content).toMatch(/clock: Thu,? 17 Dec 2026, 13:00/);
    expect(agent.jobsOf("sms:5550100")).toHaveLength(1);

    seen.length = 0;
    await model([{ role: "user", content: "hi" }], () => {}, new AbortController().signal, undefined, { user: "tel:1", address: null, channel: "ussd" }).catch(() => {});
    expect(seen.at(-1).tools.map((t: any) => t.function.name)).toEqual(["remember", "forget_all"]);
  });
});

describe("agent: delivery", () => {
  it("texts a reminder and a scheduled answer over SMS, and fills the simulator inbox", async () => {
    let now = T0;
    const sent: { to: string; text: string }[] = [];
    const answers: Model = async (_m, onText) => { onText(ANSWER); };
    const app = createApp({ env: { SMS_OPEN: "1", AGENT_TICK_MS: "20" }, model: answers, log: () => {}, now: () => now, sendSms: async (to, text) => { sent.push({ to, text }); } });
    const server = createServer((req, res) => void app.handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      app.agent.schedule(sms, { kind: "note", text: "Take tablets", in_minutes: 2 });
      app.agent.schedule(sms, { kind: "question", text: "Weather in Lisbon today", in_minutes: 3 });
      app.agent.schedule({ user: "sim:abc", address: "abc", channel: "simulator" }, { kind: "note", text: "Stretch", in_minutes: 2 });
      await wait(80);
      expect(sent).toEqual([]);
      now += 2 * MIN; await wait(120);
      expect(sent).toEqual([{ to: "+15550100", text: "Reminder: Take tablets" }]);
      now += MIN; await wait(200);
      expect(sent[1].text).toContain("Sunny, 21C.");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect((await (await fetch(`${base}/inbox?phone=abc`)).json()).texts.map((t: any) => t.text)).toEqual(["Reminder: Stretch"]);
      expect((await (await fetch(`${base}/inbox?phone=abc`)).json()).texts).toEqual([]);
    } finally { server.close(); app.close(); }
  });
});
