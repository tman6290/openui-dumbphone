// The same menus over plain SMS, for a real handset with no USSD code.
// An Android phone running "SMS Gateway for Android" (https://sms-gate.app) holds a SIM.
// It forwards every text it receives to POST /sms, and sends our reply back as a text.
// One screen is one 160-character SMS, so the renderer needs no changes.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Session } from "./session.js";

export interface SmsConfig {
  newSession: () => Session;
  /** Delivers one text. The default posts to the SMS Gateway for Android cloud API. */
  send: (to: string, text: string) => Promise<void>;
  /** Only these numbers get answers. Empty means anyone who texts the SIM. */
  allow?: string[];
  /** Webhook signing key from the app (Settings, Webhooks). Unsigned requests are refused when set. */
  signingKey?: string;
  ttlMs?: number;
}

const digits = (n: string) => n.replace(/\D/g, "").replace(/^0+/, "");
/** "+234 803 ..." and "0803 ..." are the same caller. */
const sameNumber = (a: string, b: string) => {
  const x = digits(a), y = digits(b);
  return x.length >= 7 && y.length >= 7 && (x.endsWith(y.slice(-10)) || y.endsWith(x.slice(-10)));
};

const GREETING = /^(hi|hello|hey|menu|start|home|\*\d+#)$/i;

export function smsGateway(cfg: SmsConfig) {
  const ttl = cfg.ttlMs ?? 15 * 60_000;
  const chats = new Map<string, { session: Session; queue: Promise<void> }>();
  const seen = new Set<string>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, c] of chats) if (now - c.session.lastSeen > ttl) chats.delete(k);
    if (seen.size > 5000) seen.clear();
  }, 60_000).unref();

  function verify(raw: string, headers: Record<string, string | string[] | undefined>): boolean {
    if (!cfg.signingKey) return true;
    const sig = String(headers["x-signature"] ?? ""), ts = String(headers["x-timestamp"] ?? "");
    if (!sig || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
    const want = createHmac("sha256", cfg.signingKey).update(raw + ts).digest("hex");
    return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }

  /** One text in, one text out. Texts from one number are answered in order. */
  function receive(from: string, text: string): Promise<void> {
    const key = digits(from).slice(-10);
    let chat = chats.get(key);
    const fresh = !chat;
    if (!chat) chats.set(key, (chat = { session: cfg.newSession(), queue: Promise.resolve() }));
    const c = chat;
    c.queue = c.queue
      .then(async () => {
        const input = text.trim();
        const screen = await c.session.handle(fresh && (!input || GREETING.test(input)) ? null : input);
        await cfg.send(from, screen);
      })
      .catch((err) => console.error("sms", err));
    return c.queue;
  }

  /** Handles the webhook body. Returns the HTTP status; the reply itself goes out as a text. */
  function webhook(raw: string, headers: Record<string, string | string[] | undefined>): number {
    if (!verify(raw, headers)) return 401;
    let event: any;
    try { event = JSON.parse(raw); } catch { return 400; }
    if (event?.event !== "sms:received") return 200;
    const from = String(event.payload?.sender ?? ""), text = String(event.payload?.message ?? "");
    // The app retries a delivery it thinks failed. Answer each text once.
    const id = String(event.id ?? event.payload?.messageId ?? "");
    if (!from || (id && seen.has(id))) return 200;
    if (id) seen.add(id);
    if (cfg.allow?.length && !cfg.allow.some((n) => sameNumber(n, from))) return 200;
    void receive(from, text);
    return 200;
  }

  return { webhook, receive };
}

/** Sends through the SMS Gateway for Android cloud server, with the login shown on the app's Home tab. */
export function smsGateSender(user: string, pass: string, baseUrl = "https://api.sms-gate.app/3rdparty/v1") {
  const auth = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
  return async (to: string, text: string) => {
    const res = await fetch(baseUrl.replace(/\/$/, "") + "/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify({ phoneNumbers: [to], textMessage: { text } }),
    });
    if (!res.ok) throw new Error(`SMS gateway HTTP ${res.status}`);
  };
}
