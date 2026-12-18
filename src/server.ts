// HTTP front door. One endpoint speaks the Africa's Talking USSD callback format;
// the built-in handset simulator calls the same endpoint.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_NOTE, Agent, type Job } from "./agent.js";
import { BUSY, Limits } from "./limits.js";
import { openAiCompatible, recorded, type Tool } from "./llm.js";
import { LIVE_DATA_NOTE, monidTools } from "./monid.js";
import { HOME, HOME_LIVE, library, systemPrompt } from "./prompt.js";
import { Session, type CallerContext, type Model } from "./session.js";
import { timingSafeEqual } from "node:crypto";
import { TEXT_OTHERS_NOTE, keyOf, sameNumber, smsGateSender, smsGateway, textDrafts } from "./sms.js";

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const MAX_BODY = 20_000;
const MAX_SESSIONS = 500;
const SESSION_TTL = 10 * 60_000;
// The page and its bundle come from this server alone. Inline script and style are the page's own.
const HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
};

/**
 * The address to listen on. This machine alone by default: on a shared Wi-Fi, every other
 * device could otherwise open the simulator. Set HOST=0.0.0.0 for a deliberate public deploy.
 */
export const bindHost = (env: Record<string, string | undefined>) => env.HOST?.trim() || "127.0.0.1";

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/**
 * Africa's Talking sends every reply of the call joined with "*". The newest
 * reply is whatever follows the text we saw last time.
 */
export function newestInput(seen: string, text: string): string {
  if (!text) return "";
  if (seen && text.startsWith(seen + "*")) return text.slice(seen.length + 1);
  if (!seen) return text;
  return text.slice(text.lastIndexOf("*") + 1);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let data = "", done = false;
    const fail = (err: Error) => { if (!done) { done = true; reject(err); } };
    req.on("data", (c) => {
      data += c;
      if (data.length > MAX_BODY) { fail(new HttpError(413, "Too large")); req.resume(); }
    });
    req.on("end", () => { if (!done) { done = true; resolve(data); } });
    req.on("error", fail);
    req.on("close", () => fail(new HttpError(400, "Closed early")));
  });
}

function serveStatic(path: string, res: ServerResponse, head: boolean) {
  const rel = normalize(path === "/" ? "/index.html" : path).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC, rel);
  let content: Buffer;
  try {
    if (!file.startsWith(PUBLIC) || !statSync(file).isFile()) throw new Error("not a file");
    content = readFileSync(file);
  } catch {
    res.writeHead(404, HEADERS).end("Not found");
    return;
  }
  res.writeHead(200, { ...HEADERS, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": content.length, "cache-control": "no-cache" }).end(head ? undefined : content);
}

export interface AppConfig {
  env?: Record<string, string | undefined>;
  /** Replaces the model the environment would pick. Tests pass a scripted one. */
  model?: Model;
  /** Replaces the SMS sender. Tests collect the texts. */
  sendSms?: (to: string, text: string) => Promise<void>;
  log?: (line: string) => void;
  /** The clock the scheduler reads. Tests move it forward. */
  now?: () => number;
}

/** Builds the request handler from settings. Nothing listens until the caller starts a server. */
export function createApp(cfg: AppConfig = {}) {
  const env = cfg.env ?? process.env;
  const log = cfg.log ?? console.log;
  const num = (key: string, fallback: number) => (Number.isFinite(Number(env[key])) && env[key] ? Number(env[key]) : fallback);

  const LIMIT = num("USSD_LIMIT", 160);
  const DEADLINE = num("USSD_DEADLINE_MS", 9000);
  // OpenUI Cloud is the default (free models, key from `npx @openuidev/cli generate-api-key`).
  // Any OpenAI-compatible endpoint works through LLM_BASE_URL + LLM_API_KEY + LLM_MODEL.
  const apiKey = env.LLM_API_KEY || env.THESYS_API_KEY || "";
  const baseUrl = env.LLM_BASE_URL || "https://api.thesys.dev/v1";
  // The strongest free model answers; the fastest free one steps in when it refuses a request.
  const modelName = env.LLM_MODEL || "google/gemini-4-carbon-free";
  const fallbackModel = env.LLM_FALLBACK_MODEL ?? (env.LLM_BASE_URL ? "" : "google/gemini-4-hydrogen-free");
  // A second provider with its own key, for when the first one's daily allowance is spent.
  const backupKey = env.BACKUP_LLM_API_KEY || env.GEMINI_API_KEY || "";
  const backupUrl = env.BACKUP_LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai";
  // Google's free tier counts requests per model per day, so several models make a deeper pool.
  const backupModels = (env.BACKUP_LLM_MODEL || "gemini-4-hydrogen,gemini-3.8-flash,gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash").split(",").map((m) => m.trim()).filter(Boolean);
  const backupEffort = env.BACKUP_LLM_REASONING_EFFORT ?? "";
  const fallbacks = [
    // Several models, in order: free ones first, then a paid one for when the free pool is spent.
    ...fallbackModel.split(",").map((m) => m.trim()).filter(Boolean).map((model) => ({ model })),
    ...(backupKey ? backupModels.map((model) => ({ model, baseUrl: backupUrl, apiKey: backupKey, extra: backupEffort ? { reasoning_effort: backupEffort } : {}, firstByteMs: num("BACKUP_FIRST_BYTE_MS", 35_000) })) : []),
  ];
  // A phone call is waiting on the answer, so the model is asked not to deliberate for long.
  const effort = env.LLM_REASONING_EFFORT ?? "minimal";

  const limits = new Limits({
    perCaller: num("RATE_QUESTIONS", 10),
    windowMs: num("RATE_WINDOW_MS", 10 * 60_000),
    dailyQuestions: num("DAILY_QUESTIONS", 300),
    dailyLookups: num("DAILY_LOOKUPS", 100),
    dailyTexts: num("DAILY_TEXTS", 40),
    hourlyPerNumber: num("SMS_HOURLY_PER_NUMBER", 30),
    dailyOutbound: num("SMS_DAILY_TOTAL", 300),
  });

  // SMS: the same menus through an Android phone running SMS Gateway for Android.
  const smsUser = env.SMS_GATE_USER || "", smsPass = env.SMS_GATE_PASS || "";
  const smsAllow = (env.SMS_ALLOW ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const smsKey = env.SMS_GATE_SIGNING_KEY || "";
  const smsOpen = env.SMS_OPEN === "1";
  // The Android's own number. Texting it, or answering it, would loop until the SIM is empty.
  const smsSelf = (env.SMS_SELF ?? "").trim();
  const rawSend = cfg.sendSms ?? (smsUser && smsPass ? smsGateSender(smsUser, smsPass, env.SMS_GATE_URL || undefined) : null);
  // Every text that leaves passes here: replies, reminders and texts to friends alike.
  const smsSend = rawSend
    ? async (to: string, text: string) => {
        if (smsSelf && sameNumber(smsSelf, to)) throw new Error("not sent: that is the gateway's own number");
        if (!limits.outbound(keyOf(to))) throw new Error("not sent: outbound text cap reached");
        await rawSend(to, text);
      }
    : null;

  // With a Monid key the model can look up live data (web search and any data API Monid lists).
  const monidKey = env.MONID_API_KEY || "";
  const live = Boolean((apiKey || cfg.model) && monidKey);
  const lookups: Tool[] = live
    ? monidTools({ apiKey: monidKey, maxUsdPerCall: num("MONID_MAX_USD", 0.06) }).map((t) => ({
        ...t,
        // Every lookup costs money, so each one draws on the day's budget.
        outside: true,
        run: (args, signal) => (limits.lookup() ? t.run(args, signal) : Promise.resolve("Lookups are used up for today. Answer from what you know and say it may be out of date.")),
      }))
    : [];
  // Reminders, scheduled questions and memory. Kept in a file so a restart loses nothing.
  const agent = new Agent({ file: env.DATA_DIR ? join(env.DATA_DIR, "agent.json") : cfg.env ? undefined : "data/agent.json", timeZone: env.LOCAL_TZ, now: cfg.now });
  // Texting other people needs a gateway and an allow list: those are the only numbers it can reach.
  const drafts = smsSend && smsAllow.length ? textDrafts({ send: smsSend, allow: smsAllow, spend: () => limits.text() }) : null;
  const textOthers = drafts ? [drafts.tool] : [];
  const tools = [...lookups, ...agent.tools(), ...textOthers];
  const home = live ? HOME_LIVE : HOME;
  const basePrompt = systemPrompt + (live ? "\n" + LIVE_DATA_NOTE : "") + "\n" + AGENT_NOTE;
  const promptFor = (who: CallerContext | undefined) => `${basePrompt}${textOthers.length && who?.channel === "sms" ? "\n" + TEXT_OTHERS_NOTE : ""}\n\n${agent.briefing(who)}`;
  const model: Model =
    cfg.model ??
    (apiKey
      ? openAiCompatible({ baseUrl, apiKey, model: modelName, fallbacks, system: promptFor, extra: effort ? { reasoning_effort: effort } : undefined, tools })
      : recorded());

  const newSession = (caller: string | null, deadlineMs: number, who?: CallerContext) =>
    new Session({ library, model, home, limit: LIMIT, deadlineMs, gate: () => limits.question(caller), who });

  // ----- SMS gateway -----
  let smsOff = "off (set SMS_GATE_USER and SMS_GATE_PASS to turn it on)";
  let sms: ReturnType<typeof smsGateway> | null = null;
  if (smsSend) {
    // An unsigned webhook lets anyone make the Android text any number, and an open
    // allow list answers every promo text the SIM receives. Both must be set.
    if (!smsOpen && (!smsKey || !smsAllow.length)) smsOff = "off (set SMS_GATE_SIGNING_KEY and SMS_ALLOW, or SMS_OPEN=1 to answer anyone)";
    else
      sms = smsGateway({
        // Nothing times out on SMS, so each text waits for a full first screen.
        newSession: (key, from) => newSession("sms:" + key, num("SMS_DEADLINE_MS", 90_000), { user: "sms:" + key, address: from, channel: "sms" }),
        send: smsSend,
        log,
        allow: smsAllow,
        signingKey: smsKey || undefined,
        maxChats: MAX_SESSIONS,
        self: smsSelf || undefined,
        drafts: drafts ?? undefined,
        onStop: (key) => agent.erase("sms:" + key),
      });
  }

  // ----- USSD -----
  interface Call {
    session: Session;
    /** The cumulative text the gateway sent last time: "1*2*hello". */
    seen: string;
    /** Opened by the built-in simulator, which has no carrier in the way. */
    simulator: boolean;
  }
  const calls = new Map<string, Call>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, c] of calls) if (now - c.session.lastSeen > SESSION_TTL) calls.delete(id);
  }, 60_000);
  sweep.unref();

  // A remote request could claim to be the simulator and store jobs under made-up handsets.
  // Only this machine's own browser gets the simulator's extras, unless the owner opens them.
  const simulatorOpen = env.SIMULATOR_OPEN === "1";
  // USSD carries the phone number as a plain field. Memory is tied to it only when the
  // gateway proves itself with the secret in its callback address: /ussd?key=...
  const ussdKey = env.USSD_KEY || "";
  const keyMatches = (given: string) => {
    const a = Buffer.from(given), b = Buffer.from(ussdKey);
    return Boolean(ussdKey) && a.length === b.length && timingSafeEqual(a, b);
  };

  async function ussd(params: URLSearchParams, caller: string | null, local: boolean, key: string): Promise<string> {
    const id = (params.get("sessionId") ?? "").slice(0, 100);
    const text = (params.get("text") ?? "").slice(0, 2000);
    if (!id) return "END Missing sessionId";
    let call = calls.get(id);
    let input: string | null;
    if (!call) {
      // Calls that never asked anything give up their place first, so idle dials cannot fill the server.
      if (calls.size >= MAX_SESSIONS) for (const [key, c] of calls) if (c.session.atHome) { calls.delete(key); if (calls.size < MAX_SESSIONS) break; }
      if (calls.size >= MAX_SESSIONS) return `END ${BUSY}`;
      const simulator = params.get("simulator") === "1" && (local || simulatorOpen);
      const phone = (params.get("phoneNumber") ?? "").slice(0, 60);
      // The simulator's handset id stands in for a phone number, so memory and reminders work there too.
      const who: CallerContext = simulator ? { user: phone ? "sim:" + phone : null, address: phone || null, channel: "simulator" } : { user: phone && keyMatches(key) ? "tel:" + phone : null, address: null, channel: "ussd" };
      call = { session: newSession(caller, DEADLINE, who), seen: "", simulator };
      calls.set(id, call);
      // Dialling *code*1# arrives as a first request that already carries input.
      input = text || null;
    } else input = newestInput(call.seen, text);
    call.seen = text;
    // A carrier gateway drops a call that waits too long, so DEADLINE is short. The
    // simulator has no such limit and may ask the server to hold the reply longer.
    const patience = call.simulator ? Math.min(Number(params.get("waitMs")) || DEADLINE, 60_000) : DEADLINE;
    return `CON ${await call.session.handle(input, patience)}`;
  }

  // ----- texts the server sends on its own clock -----
  /** Texts waiting for a simulator handset, by handset id. A real phone gets an SMS instead. */
  const inbox = new Map<string, { id: number; text: string }[]>();
  const toInbox = (job: Job, text: string) => {
    const list = inbox.get(job.address) ?? [];
    list.push({ id: job.id * 1000 + job.runsLeft, text });
    inbox.set(job.address, list.slice(-5));
  };
  function deliver(job: Job) {
    const who: CallerContext = { user: job.user, address: job.address, channel: job.channel };
    log(`${new Date().toISOString()} agent: ${job.kind} due for ..${job.address.slice(-2)} on ${job.channel}`);
    if (job.channel === "sms") {
      if (!sms) return;
      // The owner may have taken the number off the list since the job was set.
      if (smsAllow.length && !smsAllow.some((n) => sameNumber(n, job.address))) { agent.dropJobs(job.user); return; }
      // A scheduled question spends a model answer, so it passes the same limits as a typed one.
      if (job.kind === "note") void sms.push(job.address, { note: `Reminder: ${job.text}` });
      else void sms.push(job.address, { question: job.text });
      return;
    }
    if (job.kind === "note") { toInbox(job, `Reminder: ${job.text}`); return; }
    void newSession(job.user, 60_000, who).question(job.text, 60_000).then((screen) => toInbox(job, screen)).catch((err) => console.error("agent", err));
  }
  agent.start(deliver, num("AGENT_TICK_MS", 5000));

  // With PUBLIC_PATHS set, a request that came through a proxy or tunnel reaches those
  // paths only. "PUBLIC_PATHS=/sms" opens the SMS webhook and keeps the rest on this machine.
  const publicPaths = (env.PUBLIC_PATHS ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const forwarded = (req: IncomingMessage) => Boolean(req.headers["x-forwarded-for"] || req.headers["cf-connecting-ip"] || req.headers["forwarded"]);
  /** Who to count questions against. A direct request from this machine is not counted. */
  function callerOf(req: IncomingMessage): string | null {
    const via = String(req.headers["cf-connecting-ip"] ?? "") || String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (via) return "ip:" + via;
    const ip = req.socket.remoteAddress ?? "";
    return /^(::1|::ffff:127\.|127\.)/.test(ip) ? null : "ip:" + ip;
  }

  async function handler(req: IncomingMessage, res: ServerResponse) {
    let path = "";
    try {
      // "//" and other malformed targets fail to parse. They get a 400, not a hung connection.
      let url: URL;
      try { url = new URL(req.url ?? "/", "http://x"); } catch { throw new HttpError(400, "Bad request"); }
      path = url.pathname;
      if (publicPaths.length && forwarded(req) && !publicPaths.includes(path)) { res.writeHead(404, HEADERS).end("Not found"); return; }
      // A page on another site, open in this machine's browser, can post here and would count
      // as local. Browsers name the sending site, so such requests are turned away.
      const origin = String(req.headers.origin ?? "");
      if (origin && path !== "/sms") {
        let host = "";
        try { host = new URL(origin).host; } catch { /* "null" and other non-sites */ }
        if (!host || host !== req.headers.host) throw new HttpError(403, "Cross-site request refused");
      }
      const local = callerOf(req) === null;
      if (req.method === "POST" && path === "/ussd") {
        const raw = await readBody(req);
        let params: URLSearchParams;
        try { params = (req.headers["content-type"] ?? "").includes("json") ? new URLSearchParams(JSON.parse(raw || "{}")) : new URLSearchParams(raw); }
        catch { throw new HttpError(400, "Bad body"); }
        const out = await ussd(params, callerOf(req), local, url.searchParams.get("key") ?? "");
        res.writeHead(200, { ...HEADERS, "content-type": "text/plain; charset=utf-8" }).end(out);
        return;
      }
      if (req.method === "POST" && path === "/sms") {
        if (!sms) { res.writeHead(404, HEADERS).end("SMS is off"); return; }
        res.writeHead(sms.webhook(await readBody(req), req.headers), HEADERS).end();
        return;
      }
      // What the model sent for a call, for the simulator's side panel. Real callers are not shown.
      if (req.method === "GET" && path === "/peek") {
        const call = calls.get(url.searchParams.get("sessionId") ?? "");
        const s = call?.simulator ? call.session : null;
        res.writeHead(200, { ...HEADERS, "content-type": "application/json", "cache-control": "no-store" }).end(
          JSON.stringify(s ? { source: s.src, streaming: s.streaming, state: s.state, tools: s.tools, live } : { source: "", streaming: false, state: {}, tools: [], live }),
        );
        return;
      }
      // Texts that arrived for a simulator handset. The handset id is its only key.
      if (req.method === "GET" && path === "/inbox") {
        const phone = url.searchParams.get("phone") ?? "";
        const texts = local || simulatorOpen ? inbox.get(phone) ?? [] : [];
        if (texts.length) inbox.delete(phone);
        res.writeHead(200, { ...HEADERS, "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ texts }));
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && path === "/health") { res.writeHead(200, HEADERS).end(req.method === "HEAD" ? undefined : "ok"); return; }
      if (req.method === "GET" || req.method === "HEAD") { serveStatic(path, res, req.method === "HEAD"); return; }
      res.writeHead(405, HEADERS).end();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) { res.end(); return; }
      // A phone gateway shows the body to the caller, so /ussd always answers in its format.
      if (path === "/ussd" && status === 500) res.writeHead(200, { "content-type": "text/plain" }).end("END Something went wrong. Dial again.");
      else res.writeHead(status, HEADERS).end(err instanceof HttpError ? err.message : "Server error");
    }
  }

  function banner(port: number) {
    log(`Handset simulator  http://localhost:${port}`);
    log(`USSD callback      POST http://localhost:${port}/ussd`);
    log(apiKey ? `Model              ${modelName} via ${baseUrl}${fallbacks.map((f) => `, then ${f.model}`).join("")}` : "Model              recorded answers (set LLM_API_KEY for a live model)");
    log(sms ? `SMS webhook        POST http://localhost:${port}/sms` : `SMS                ${smsOff}`);
    log(live ? "Live data          Monid (web search and data APIs)" : "Live data          off (set MONID_API_KEY to turn it on)");
    log(`Agent              reminders, scheduled questions and memory (${agent.timeZone})`);
    if (publicPaths.length) log(`Public paths       ${publicPaths.join(", ")}`);
  }

  /** Keeps the map of waiting simulator texts small. */
  const tidy = setInterval(() => { if (inbox.size > 200) inbox.clear(); }, 60_000);
  tidy.unref();

  return { handler, banner, smsOn: Boolean(sms), agent, sms, close: () => { clearInterval(sweep); clearInterval(tidy); agent.stop(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.loadEnvFile(); } catch { /* no .env file */ }
  // One bad request must not take every caller's session down with it.
  process.on("unhandledRejection", (err) => console.error("unhandled rejection", err));
  process.on("uncaughtException", (err) => console.error("uncaught exception", err));
  const port = Number(process.env.PORT ?? 3000);
  const app = createApp();
  const host = bindHost(process.env);
  createServer((req, res) => void app.handler(req, res)).listen(port, host, () => {
    app.banner(port);
    if (host !== "127.0.0.1") console.log(`Listening on        ${host} (reachable from other machines)`);
  });
}
