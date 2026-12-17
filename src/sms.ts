// The same menus over plain SMS, for a real handset with no USSD code.
// An Android phone running "SMS Gateway for Android" (https://sms-gate.app) holds a SIM.
// It forwards every text it receives to POST /sms, and sends our reply back as a text.
// One screen is one 160-character SMS, so the renderer needs no changes.

import { createHmac, timingSafeEqual } from "node:crypto";
import { gsmLength, toGsm7 } from "./gsm.js";
import type { Tool } from "./llm.js";
import type { Session } from "./session.js";

export interface SmsConfig {
  newSession: (key: string, from: string) => Session;
  /** Delivers one text. The default posts to the SMS Gateway for Android cloud API. */
  send: (to: string, text: string) => Promise<void>;
  /** Only these numbers get answers. Empty means anyone who texts the SIM. */
  allow?: string[];
  /** Webhook signing key from the app (Settings, Webhooks). Unsigned requests are refused when set. */
  signingKey?: string;
  ttlMs?: number;
  /** Conversations held at once. Past this, new numbers get a busy text. */
  maxChats?: number;
}

const HINT = "0 back, 00 home, or type a question.";

const digits = (n: string) => n.replace(/\D/g, "").replace(/^0+/, "");
/** "+234 803 ..." and "0803 ..." are the same caller. */
export const sameNumber = (a: string, b: string) => {
  const x = digits(a), y = digits(b);
  return x.length >= 7 && y.length >= 7 && (x.endsWith(y.slice(-10)) || y.endsWith(x.slice(-10)));
};

/** The longer text when it fits in one SMS, else the plain one. */
const fit = (long: string, plain: string) => (gsmLength(long) <= 160 ? long : plain);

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
    if (!chat) {
      if (chats.size >= (cfg.maxChats ?? 500)) return cfg.send(from, "Busy. Try again later.").catch((err) => console.error("sms", err));
      chats.set(key, (chat = { session: cfg.newSession(key, from), queue: Promise.resolve() }));
    }
    const c = chat;
    c.queue = c.queue
      .then(async () => {
        const input = text.trim();
        let screen: string;
        if (fresh && /^[\d*#]+$/.test(input)) {
          // A digit that answers a menu from an expired conversation must not pick from the new one.
          const menu = await c.session.handle(null);
          screen = fit(`Session ended.\n${menu}`, menu);
        } else if (fresh && (!input || GREETING.test(input))) {
          // The first text of a conversation also names the keys the menus never mention.
          const menu = await c.session.handle(null);
          screen = fit(`${menu}\n${HINT}`, menu);
        } else screen = await c.session.handle(input);
        await cfg.send(from, screen);
      })
      .catch((err) => console.error("sms", err));
    return c.queue;
  }

  /**
   * A text the caller did not just ask for: a reminder, or a scheduled question's answer.
   * A question runs in the caller's own conversation, so a digit they reply with picks from it.
   */
  function push(to: string, item: { note: string } | { question: string; heading?: string }): Promise<void> {
    if ("note" in item) return cfg.send(to, toGsm7(item.note).slice(0, 160)).catch((err) => console.error("sms", err));
    const key = digits(to).slice(-10);
    let chat = chats.get(key);
    if (!chat) chats.set(key, (chat = { session: cfg.newSession(key, to), queue: Promise.resolve() }));
    const c = chat;
    c.queue = c.queue
      .then(async () => {
        await cfg.send(to, await c.session.question(item.question));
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

  return { webhook, receive, push };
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

/** Added to the system prompt when the caller can text other people. */
export const TEXT_OTHERS_NOTE = `
You can text other people for the caller with send_texts, for example each friend's share of a bill. Ask for the phone numbers if you do not have them (a text Input, numbers separated by spaces). Send only when the caller asked for it, one short message per person, and then confirm who was texted. If a number is refused, say that the owner of this service has not approved it.`;

/**
 * Lets the model text people other than the caller. Only numbers on the owner's allow list
 * can be reached, so the service cannot be used to message strangers.
 */
export function sendTextsTool(cfg: { send: (to: string, text: string) => Promise<void>; allow: string[]; spend: () => boolean }): Tool {
  return {
    name: "send_texts",
    description: "Text up to 5 other people on the caller's behalf, such as each friend's share of a bill. Each message should stand alone: the reader has not seen this conversation.",
    parameters: {
      type: "object",
      properties: {
        texts: {
          type: "array",
          maxItems: 5,
          items: { type: "object", properties: { to: { type: "string", description: "Phone number" }, text: { type: "string", description: "The message, under 120 characters" } }, required: ["to", "text"] },
        },
      },
      required: ["texts"],
    },
    available: (who) => who?.channel === "sms" && Boolean(who.address) && cfg.allow.length > 0,
    label: (a) => `Text ${Array.isArray(a.texts) ? a.texts.length : 0} people`,
    async run(a, _signal, who) {
      if (!who?.address) return "No caller.";
      const out: string[] = [];
      for (const item of (Array.isArray(a.texts) ? a.texts : []).slice(0, 5)) {
        const to = String(item?.to ?? "").trim(), text = String(item?.text ?? "").replace(/\s+/g, " ").trim();
        if (!to || !text) { out.push(`${to || "?"}: skipped, number or message missing`); continue; }
        if (sameNumber(to, who.address)) { out.push(`${to}: skipped, that is the caller's own number`); continue; }
        const approved = cfg.allow.find((n) => sameNumber(n, to));
        if (!approved) { out.push(`${to}: refused, not an approved number`); continue; }
        if (!cfg.spend()) { out.push(`${to}: not sent, today's text allowance is used up`); continue; }
        // The reader is told who asked, and gets the approved spelling of their number.
        try { await cfg.send(approved, toGsm7(`From ${who.address}: ${text}`).slice(0, 160)); out.push(`${to}: sent`); }
        catch { out.push(`${to}: failed to send`); }
      }
      return out.join("\n") || "Nothing to send.";
    },
  };
}
