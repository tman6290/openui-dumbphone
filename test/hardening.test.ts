// One test per audit finding: each of these was a way to crash, stall or overspend the server.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, type AppConfig } from "../src/server.js";
import { Limits } from "../src/limits.js";
import { openAiCompatible, type Tool } from "../src/llm.js";
import { HOME, library } from "../src/prompt.js";
import { Session, type ChatMessage, type Model } from "../src/session.js";
import { smsGateway } from "../src/sms.js";
import { parseEntry } from "../src/validate.js";

const ANSWER = 'root = Stack([t])\nt = TextContent("Fine.")\n';
const answers: Model = async (_m, onText) => { onText(ANSWER); };

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); vi.unstubAllGlobals(); });
async function start(cfg: AppConfig) {
  const app = createApp({ env: {}, model: answers, log: () => {}, ...cfg });
  const server = createServer((req, res) => void app.handler(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ussd = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(base + "/ussd", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }).then((r) => r.text());
  return { app, base, ussd };
}
const smsEvent = (id: string, sender: string, message: string) => JSON.stringify({ event: "sms:received", id, payload: { sender, message } });

describe("static files", () => {
  it("answers 404 for a folder and keeps serving", async () => {
    const { base } = await start({});
    expect((await fetch(base + "/vendor")).status).toBe(404);
    expect((await fetch(base + "/..%2f..%2fpackage.json")).status).toBe(404);
    expect((await fetch(base + "/health")).status).toBe(200);
    const page = await fetch(base + "/");
    expect(page.status).toBe(200);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(base + "/", { method: "HEAD" })).status).toBe(200);
  });
});

describe("odd requests", () => {
  it("answers 400 to a target that does not parse", async () => {
    const { app } = await start({});
    let status = 0, ended = false;
    const res: any = { headersSent: false, writeHead(code: number) { status = code; this.headersSent = true; return this; }, end() { ended = true; } };
    await app.handler({ url: "//", method: "GET", headers: {}, socket: {} } as any, res);
    expect(status).toBe(400);
    expect(ended).toBe(true);
  });

  it("lets a new caller in when idle dials hold every place", async () => {
    const { ussd } = await start({});
    for (let i = 0; i < 500; i++) await ussd({ sessionId: "idle" + i, text: "" });
    expect(await ussd({ sessionId: "real", text: "" })).toContain("CON AI on any phone");
  });
});

describe("a provider that cannot be reached", () => {
  it("hands over to the next one when the connection fails or stalls", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      asked.push(String(url));
      if (String(url).includes("down.test")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
      if (String(url).includes("stuck.test")) return new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
    });
    const model = openAiCompatible({ baseUrl: "http://down.test", apiKey: "k", model: "a", system: "", fallbacks: [{ model: "b", baseUrl: "http://stuck.test", firstByteMs: 50 }, { model: "c", baseUrl: "http://up.test" }] });
    let out = "";
    const started = Date.now();
    await model([{ role: "user", content: "q" }], (d) => { out += d; }, new AbortController().signal);
    expect(out).toBe(ANSWER);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(asked.map((u) => new URL(u).host)).toEqual(["down.test", "stuck.test", "up.test"]);
  });
});

describe("SMS webhook", () => {
  it("stays off without a signing key and an allow list", async () => {
    const sent: string[] = [];
    const sendSms = async (to: string) => { sent.push(to); };
    for (const env of [{}, { SMS_GATE_SIGNING_KEY: "k" }, { SMS_ALLOW: "+15550100" }]) {
      const { app, base } = await start({ env, sendSms });
      expect(app.smsOn).toBe(false);
      expect((await fetch(base + "/sms", { method: "POST", body: smsEvent("e1", "+15550100", "hi") })).status).toBe(404);
    }
    expect(sent).toEqual([]);
  });

  it("refuses an unsigned event when on, and texts nobody", async () => {
    const sent: string[] = [];
    const { app, base } = await start({ env: { SMS_GATE_SIGNING_KEY: "k", SMS_ALLOW: "+15550100" }, sendSms: async (to) => { sent.push(to); } });
    expect(app.smsOn).toBe(true);
    expect((await fetch(base + "/sms", { method: "POST", body: smsEvent("e1", "+19995550123", "hi") })).status).toBe(401);
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toEqual([]);
  });

  it("does not let a digit from an expired conversation pick from the new menu", async () => {
    const sent: string[] = [];
    let asked = 0;
    const gw = smsGateway({
      newSession: () => new Session({ library, model: async (m, t) => { asked++; t(ANSWER); }, home: HOME, deadlineMs: 2000 }),
      send: async (_to, text) => { sent.push(text); },
    });
    await gw.receive("+15550100", "3");
    expect(asked).toBe(0);
    expect(sent[0]).toMatch(/^Session ended\.\n/);
    expect(sent[0]).toContain("1.Plan a weekend");
    await gw.receive("+15550100", "3");
    expect(asked).toBe(1);
  });

  it("names the hidden keys in the first reply", async () => {
    const sent: string[] = [];
    const gw = smsGateway({ newSession: () => new Session({ library, model: answers, home: HOME }), send: async (_to, text) => { sent.push(text); } });
    await gw.receive("+15550100", "hi");
    expect(sent[0]).toContain("0 back, 00 home, or type a question.");
    expect(sent[0].length).toBeLessThanOrEqual(160);
  });
});

describe("spending", () => {
  function sse(events: object[]) {
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  const greedy = () => sse([{ choices: [{ delta: { tool_calls: Array.from({ length: 25 }, (_, i) => ({ index: i, id: `c${i}`, function: { name: "lookup", arguments: "{}" } })) } }] }]);

  it("runs 4 lookups at most for one answer, 2 per round", async () => {
    let requests = 0, runs = 0;
    const perRound: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      requests++;
      const offered = Boolean(JSON.parse(init.body).tools);
      if (!offered) return sse([{ choices: [{ delta: { content: ANSWER } }] }]);
      perRound.push(0);
      return greedy();
    });
    const tool: Tool = { name: "lookup", description: "", parameters: {}, run: async () => { runs++; perRound[perRound.length - 1]++; return "x"; } };
    const model = openAiCompatible({ baseUrl: "http://model.test", apiKey: "k", model: "m", system: "", tools: [tool] });
    let out = "";
    await model([{ role: "user", content: "q" }], (d) => { out += d; }, new AbortController().signal);
    expect(runs).toBe(4);
    expect(perRound).toEqual([2, 2]);
    expect(requests).toBe(3);
    expect(out).toBe(ANSWER);
  });

  it("treats an error event inside a 200 stream as a failure, and tries the second model", async () => {
    const models: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      const name = JSON.parse(init.body).model;
      models.push(name);
      return name === "strong" ? sse([{ error: { message: "You've used today's free-model requests.", code: "429" } }]) : sse([{ choices: [{ delta: { content: ANSWER } }] }]);
    });
    let out = "";
    const both = openAiCompatible({ baseUrl: "http://model.test", apiKey: "k", model: "strong", fallbacks: [{ model: "fast", baseUrl: "http://second.test", apiKey: "k2" }], system: "" });
    await both([{ role: "user", content: "q" }], (d) => { out += d; }, new AbortController().signal);
    expect(models).toEqual(["strong", "fast"]);
    expect(out).toBe(ANSWER);
    // The provider that refused is left alone for a while: the next answer goes straight to the second.
    await both([{ role: "user", content: "q2" }], () => {}, new AbortController().signal);
    expect(models).toEqual(["strong", "fast", "fast"]);
    await expect(openAiCompatible({ baseUrl: "http://model.test", apiKey: "k", model: "strong", system: "" })([{ role: "user", content: "q" }], () => {}, new AbortController().signal)).rejects.toThrow(/free-model/);
  });

  it("keeps parallel tool calls apart when the provider sends no index, and returns its token", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.messages.at(-1).role === "tool") return sse([{ choices: [{ delta: { content: ANSWER } }] }]);
      return sse([{ choices: [{ delta: { tool_calls: [
        { id: "a", type: "function", function: { name: "lookup", arguments: '{"q":1}' }, extra_content: { google: { thought_signature: "sig" } } },
        { id: "b", type: "function", function: { name: "lookup", arguments: '{"q":2}' } },
      ] } }] }]);
    });
    const seen: any[] = [];
    const tool: Tool = { name: "lookup", description: "", parameters: {}, run: async (a) => { seen.push(a.q); return "x"; } };
    await openAiCompatible({ baseUrl: "http://model.test", apiKey: "k", model: "m", system: "", tools: [tool] })([{ role: "user", content: "q" }], () => {}, new AbortController().signal);
    expect(seen.sort()).toEqual([1, 2]);
    const sentBack = bodies[1].messages.find((m: any) => m.role === "assistant").tool_calls;
    expect(sentBack.map((c: any) => c.function.name)).toEqual(["lookup", "lookup"]);
    expect(sentBack[0].extra_content.google.thought_signature).toBe("sig");
  });

  it("cuts off a model stream that stalls", async () => {
    vi.stubGlobal("fetch", (_url: string, init: any) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))));
    const model = openAiCompatible({ baseUrl: "http://model.test", apiKey: "k", model: "m", system: "", timeoutMs: 80 });
    const started = Date.now();
    await expect(model([{ role: "user", content: "q" }], () => {}, new AbortController().signal)).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("limits questions per caller and per day", () => {
    let now = Date.UTC(2026, 0, 1, 12);
    const limits = new Limits({ perCaller: 2, windowMs: 1000, dailyQuestions: 5, dailyLookups: 1, now: () => now });
    expect(limits.question("a")).toBeNull();
    expect(limits.question("a")).toBeNull();
    expect(limits.question("a")).toMatch(/Too many/);
    expect(limits.question("b")).toBeNull();
    now += 2000;
    expect(limits.question("a")).toBeNull();
    expect(limits.question(null)).toBeNull();
    expect(limits.question(null)).toMatch(/Busy/);
    expect(limits.lookup()).toBe(true);
    expect(limits.lookup()).toBe(false);
    now += 24 * 3600_000;
    expect(limits.question("a")).toBeNull();
    expect(limits.lookup()).toBe(true);
  });

  it("refuses a caller past the rate limit over HTTP, and counts by forwarded address", async () => {
    let asked = 0;
    const { ussd } = await start({ env: { RATE_QUESTIONS: "2" }, model: async (_m, t) => { asked++; t(ANSWER); } });
    const from = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 4; i++) { await ussd({ sessionId: "s" + i, text: "" }, from); await ussd({ sessionId: "s" + i, text: "why is the sky blue" }, from); }
    expect(asked).toBe(2);
    expect(await ussd({ sessionId: "s9", text: "another question" }, from)).toContain("Too many questions");
    expect(await ussd({ sessionId: "other", text: "a question" }, { "x-forwarded-for": "203.0.113.10" })).toContain("Fine.");
  });

  it("keeps a tunnel to the listed public paths", async () => {
    const { base, ussd } = await start({ env: { PUBLIC_PATHS: "/sms" } });
    expect((await fetch(base + "/", { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(404);
    expect(await ussd({ sessionId: "s", text: "" }, { "x-forwarded-for": "203.0.113.9" })).toBe("Not found");
    expect(await ussd({ sessionId: "s", text: "" })).toContain("CON ");
  });
});

describe("input", () => {
  it("ignores a model-written pattern, so a crafted one cannot stall the server", () => {
    const field: any = { kind: "text", rules: { pattern: "^(a+)+$" } };
    const started = Date.now();
    expect(parseEntry(field, "a".repeat(60) + "!")).toEqual({ value: "a".repeat(60) + "!" });
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("cuts typed input at 160 characters and sends the last 6 turns", async () => {
    const seen: ChatMessage[][] = [];
    const session = new Session({ library, model: async (m, t) => { seen.push(m); t(ANSWER); }, home: HOME, deadlineMs: 2000 });
    await session.handle(null);
    await session.handle("x".repeat(15_000));
    expect(seen[0][0].content.length).toBe(160);
    for (let i = 0; i < 6; i++) await session.handle(`question number ${i}`);
    const last = seen.at(-1)!;
    expect(last.length).toBeLessThanOrEqual(6);
    expect(last[0].role).toBe("user");
    expect(last.at(-1)!.content).toBe("question number 5");
  });

  it("rejects an oversize request body with 413", async () => {
    const { base } = await start({});
    const res = await fetch(base + "/ussd", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "sessionId=a&text=" + "x".repeat(30_000) });
    expect(res.status).toBe(413);
  });

  it("treats short text such as 2+2 as a question", async () => {
    let asked = "";
    const session = new Session({ library, model: async (m, t) => { asked = m.at(-1)!.content; t(ANSWER); }, home: HOME, deadlineMs: 2000 });
    await session.handle(null);
    expect(await session.handle("2+2")).toContain("Fine.");
    expect(asked).toBe("2+2");
    expect(await session.handle("7")).toContain("Not an option.");
  });
});

describe("model failure", () => {
  it("retries once, then offers Try again", async () => {
    let calls = 0;
    const flaky: Model = async (_m, t) => { calls++; if (calls <= 2) throw new Error("boom"); t(ANSWER); };
    const session = new Session({ library, model: flaky, home: HOME, deadlineMs: 2000 });
    await session.handle(null);
    const failed = await session.handle("what time is it");
    expect(calls).toBe(2);
    expect(failed).toContain("No answer came back.");
    expect(failed).toContain("1.Try again");
    expect(await session.handle("1")).toContain("Fine.");
  });

  it("recovers on the retry without bothering the caller", async () => {
    let calls = 0;
    const session = new Session({ library, model: async (_m, t) => { if (++calls === 1) throw new Error("boom"); t(ANSWER); }, home: HOME, deadlineMs: 2000 });
    await session.handle(null);
    expect(await session.handle("what time is it")).toContain("Fine.");
  });
});

describe("simulator-only extras", () => {
  it("shows the side panel for simulator calls only", async () => {
    const { base, ussd } = await start({});
    await ussd({ sessionId: "phone", text: "" }); await ussd({ sessionId: "phone", text: "a real question" });
    await ussd({ sessionId: "sim", text: "", simulator: "1" }); await ussd({ sessionId: "sim", text: "a sim question" });
    const peek = async (id: string) => (await (await fetch(`${base}/peek?sessionId=${id}`)).json()).source;
    expect(await peek("phone")).toBe("");
    expect(await peek("sim")).toContain("Fine.");
  });

  it("holds the line past the carrier limit for the simulator only", async () => {
    const slow: Model = async (_m, t) => { await new Promise((r) => setTimeout(r, 600)); t(ANSWER); };
    const { ussd } = await start({ env: { USSD_DEADLINE_MS: "100" }, model: slow });
    await ussd({ sessionId: "phone", text: "", waitMs: "5000" });
    expect(await ussd({ sessionId: "phone", text: "a question", waitMs: "5000" })).toContain("Press 9");
    await ussd({ sessionId: "sim", text: "", simulator: "1" });
    expect(await ussd({ sessionId: "sim", text: "a question", simulator: "1", waitMs: "5000" })).toContain("Fine.");
  });
});

describe("when every provider's allowance is spent", () => {
  it("fails at once on the next question, with no second walk down the chain", async () => {
    let asked = 0;
    vi.stubGlobal("fetch", async () => { asked++; return new Response(`data: ${JSON.stringify({ error: { message: "You've used today's free-model requests." } })}\n\n`, { status: 200 }); });
    const model = openAiCompatible({ baseUrl: "http://a.test", apiKey: "k", model: "a", system: "", fallbacks: [{ model: "b" }] });
    const ask = () => model([{ role: "user", content: "q" }], () => {}, new AbortController().signal);
    await expect(ask()).rejects.toMatchObject({ noRetry: true, message: expect.stringContaining("quota") });
    expect(asked).toBe(2);
    await expect(ask()).rejects.toMatchObject({ noRetry: true });
    expect(asked).toBe(2);
    const s = new Session({ library, home: HOME, deadlineMs: 2000, model });
    expect(await s.handle("why is the sky blue")).toContain("used up its allowance for today");
    expect(asked).toBe(2);
  });
});
