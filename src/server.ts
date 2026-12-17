// HTTP front door. One endpoint speaks the Africa's Talking USSD callback format;
// the built-in handset simulator calls the same endpoint.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { openAiCompatible, recorded } from "./llm.js";
import { LIVE_DATA_NOTE, monidTools } from "./monid.js";
import { HOME, HOME_LIVE, library, systemPrompt } from "./prompt.js";
import { Session } from "./session.js";
import { smsGateSender, smsGateway } from "./sms.js";

try { process.loadEnvFile(); } catch { /* no .env file */ }

const PORT = Number(process.env.PORT ?? 3000);
const LIMIT = Number(process.env.USSD_LIMIT ?? 160);
const DEADLINE = Number(process.env.USSD_DEADLINE_MS ?? 9000);
// OpenUI Cloud is the default (free models, key from `npx @openuidev/cli generate-api-key`).
// Any OpenAI-compatible endpoint works through LLM_BASE_URL + LLM_API_KEY + LLM_MODEL.
const apiKey = process.env.LLM_API_KEY || process.env.THESYS_API_KEY || "";
const baseUrl = process.env.LLM_BASE_URL || "https://api.thesys.dev/v1";
const modelName = process.env.LLM_MODEL || "google/gemini-4-hydrogen-free";

// A phone call is waiting on the answer, so the model is asked not to deliberate for long.
const effort = process.env.LLM_REASONING_EFFORT ?? "minimal";
const extra = effort ? { reasoning_effort: effort } : undefined;

// With a Monid key the model can look up live data (web search and any data API Monid lists).
const monidKey = process.env.MONID_API_KEY || "";
const live = Boolean(apiKey && monidKey);
const tools = live ? monidTools({ apiKey: monidKey, maxUsdPerCall: Number(process.env.MONID_MAX_USD ?? 0.06) }) : undefined;
const home = live ? HOME_LIVE : HOME;

const model = apiKey
  ? openAiCompatible({ baseUrl, apiKey, model: modelName, system: live ? systemPrompt + "\n" + LIVE_DATA_NOTE : systemPrompt, extra, tools })
  : recorded();

// Optional: the same menus over SMS, through an Android phone running SMS Gateway for Android.
const smsUser = process.env.SMS_GATE_USER || "", smsPass = process.env.SMS_GATE_PASS || "";
const sms = smsUser && smsPass
  ? smsGateway({
      // Nothing times out on SMS, so each text waits for a full first screen.
      newSession: () => new Session({ library, model, home, limit: LIMIT, deadlineMs: Number(process.env.SMS_DEADLINE_MS ?? 45000) }),
      send: smsGateSender(smsUser, smsPass, process.env.SMS_GATE_URL || undefined),
      allow: (process.env.SMS_ALLOW ?? "").split(",").map((n) => n.trim()).filter(Boolean),
      signingKey: process.env.SMS_GATE_SIGNING_KEY || undefined,
    })
  : null;

interface Call {
  session: Session;
  /** The cumulative text the gateway sent last time: "1*2*hello". */
  seen: string;
}
const calls = new Map<string, Call>();
const SESSION_TTL = 10 * 60_000;
setInterval(() => {
  const now = Date.now();
  for (const [id, c] of calls) if (now - c.session.lastSeen > SESSION_TTL) calls.delete(id);
}, 60_000).unref();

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

async function ussd(params: URLSearchParams): Promise<string> {
  const id = params.get("sessionId") ?? "";
  const text = params.get("text") ?? "";
  if (!id) return "END Missing sessionId";
  let call = calls.get(id);
  let input: string | null;
  if (!call) {
    call = { session: new Session({ library, model, home, limit: LIMIT, deadlineMs: DEADLINE }), seen: "" };
    calls.set(id, call);
    // Dialling *code*1# arrives as a first request that already carries input.
    input = text || null;
  } else input = newestInput(call.seen, text);
  call.seen = text;
  // A carrier gateway drops a call that waits too long, so DEADLINE is short. A client with
  // no such limit, like the built-in simulator, may ask the server to hold the reply longer.
  const patience = Math.min(Number(params.get("waitMs")) || DEADLINE, 60_000);
  const screen = await call.session.handle(input, patience);
  return `CON ${screen}`;
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 20_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

function serveStatic(path: string, res: ServerResponse) {
  const rel = normalize(path === "/" ? "/index.html" : path).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC) || !existsSync(file)) { res.writeHead(404).end("Not found"); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/ussd") {
      const raw = await body(req);
      const params = (req.headers["content-type"] ?? "").includes("json") ? new URLSearchParams(JSON.parse(raw || "{}")) : new URLSearchParams(raw);
      const out = await ussd(params);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(out);
      return;
    }
    if (req.method === "POST" && url.pathname === "/sms") {
      if (!sms) { res.writeHead(404).end("SMS is off"); return; }
      res.writeHead(sms.webhook(await body(req), req.headers)).end();
      return;
    }
    // What the model sent for a call, for the simulator's side panel.
    if (req.method === "GET" && url.pathname === "/peek") {
      const call = calls.get(url.searchParams.get("sessionId") ?? "");
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(
        JSON.stringify(call ? { source: call.session.src, streaming: call.session.streaming, state: call.session.state, tools: call.session.tools, live } : { source: "", streaming: false, state: {}, tools: [], live }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") { res.writeHead(200).end("ok"); return; }
    if (req.method === "GET") { serveStatic(url.pathname, res); return; }
    res.writeHead(405).end();
  } catch (err) {
    console.error(err);
    res.writeHead(200, { "content-type": "text/plain" }).end("END Something went wrong. Dial again.");
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`Handset simulator  http://localhost:${PORT}`);
    console.log(`USSD callback      POST http://localhost:${PORT}/ussd`);
    console.log(apiKey ? `Model              ${modelName} via ${baseUrl}` : "Model              recorded answers (set LLM_API_KEY for a live model)");
    console.log(sms ? `SMS webhook        POST http://localhost:${PORT}/sms` : "SMS                off (set SMS_GATE_USER and SMS_GATE_PASS to turn it on)");
    console.log(live ? "Live data          Monid (web search and data APIs)" : "Live data          off (set MONID_API_KEY to turn it on)");
  });
}
