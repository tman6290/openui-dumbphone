// The same menus over plain SMS, for a real handset with no USSD code.
// An Android phone running "SMS Gateway for Android" (https://sms-gate.app) holds a SIM.
// It forwards every text it receives to POST /sms, and sends our reply back as a text.
// One screen is one 160-character SMS, so the renderer needs no changes.

import { createHmac, timingSafeEqual } from "node:crypto";
import { gsmLength, toGsm7 } from "./gsm.js";
import type { Tool } from "./llm.js";
import type { Session } from "./session.js";

export interface SmsConfig {
  /** Where the in and out lines go. null keeps them quiet. */
  log?: ((line: string) => void) | null;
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
  /** The gateway SIM's own number. A text from it is dropped, so the service cannot answer itself. */
  self?: string;
  /** Called when a caller texts STOP or FORGET: erase what is kept about them. */
  onStop?: (key: string, from: string) => void;
  /** Texts to other people that wait for the caller's go-ahead. */
  drafts?: TextDrafts;
}

/** One caller's unsent texts to other people. */
export interface Draft {
  items: { to: string; text: string }[];
  at: number;
  /** The caller has been shown the Send / Cancel screen. Only then does "1" send. */
  prompted: boolean;
}

export interface TextDrafts {
  tool: Tool;
  pending(key: string): Draft | undefined;
  /** Sends the draft and returns the line to show the caller. */
  confirm(key: string): Promise<string>;
  cancel(key: string): void;
}

const HINT = "0 back, 00 home, or type a question.";

const digits = (n: string) => n.replace(/\D/g, "").replace(/^0+/, "");
/** One person's key, whichever way their number was written. */
export const keyOf = (n: string) => digits(n).slice(-10);
/** A real handset. Short codes and named senders ("PROMO", "40404") are bulk mail or machines. */
const isPhone = (n: string) => /^\+?[\d\s().-]+$/.test(n.trim()) && digits(n).length >= 7;
const STOP = /^(stop|stop all|forget|forget me|unsubscribe)[.!]?$/i;
const STOPPED = "Stopped. Your reminders and saved details are erased. Text again to start over.";

/**
 * The texts a caller is about to send, in full, then the two keys. One SMS when it fits,
 * else as many as it takes: the caller must see every word before pressing 1.
 */
export function confirmScreens(d: Draft): string[] {
  const n = d.items.length, head = `Send to ${n} ${n === 1 ? "person" : "people"}?`, keys = "1.Send\n2.Cancel";
  const body = (i: Draft["items"][number]) => toGsm7(i.text.replace(/^From [^:]*: /, ""));
  const same = d.items.every((i) => body(i) === body(d.items[0]));
  // The same words to everyone are shown once.
  const lines = same && n > 1 ? [`"${body(d.items[0])}"`] : d.items.map((i) => `${i.to}: ${body(i)}`);
  const pieces = [head, ...lines.flatMap((l) => { const out: string[] = []; for (let rest = l; rest; rest = rest.slice(150)) out.push(rest.slice(0, 150)); return out; }), keys];
  const screens: string[] = [];
  for (const piece of pieces) {
    const joined = screens.length ? `${screens[screens.length - 1]}\n${piece}` : piece;
    if (screens.length && gsmLength(joined) <= 160) screens[screens.length - 1] = joined;
    else screens.push(piece);
  }
  return screens;
}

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
  /** Numbers that texted STOP and have had their one confirmation. */
  const stopped = new Set<string>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, c] of chats) if (now - c.session.lastSeen > ttl) chats.delete(k);
    if (seen.size > 5000) seen.clear();
  }, 60_000).unref();

  function verify(raw: string, headers: Record<string, string | string[] | undefined>): boolean {
    if (!cfg.signingKey) return true;
    const sig = String(headers["x-signature"] ?? ""), ts = String(headers["x-timestamp"] ?? "");
    // A captured request stops working after a minute. Seen ids cover repeats inside it.
    if (!sig || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 60) return false;
    const want = createHmac("sha256", cfg.signingKey).update(raw + ts).digest("hex");
    return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }

  /** A line for the owner's log: the last two digits of the number and the start of the text. */
  const note = (line: string) => { if (cfg.log !== null) (cfg.log ?? console.log)(`${new Date().toISOString()} sms: ${line}`); };

  /** One text in, one text out. Texts from one number are answered in order. */
  function receive(from: string, text: string): Promise<void> {
    const key = keyOf(from);
    // Opt-out works without the model: it cannot be talked out of it.
    if (STOP.test(text.trim())) {
      chats.delete(key);
      cfg.drafts?.cancel(key);
      if (stopped.has(key)) return Promise.resolve();
      stopped.add(key);
      cfg.onStop?.(key, from);
      return cfg.send(from, STOPPED).catch((err) => console.error("sms", String(err?.message ?? err)));
    }
    stopped.delete(key);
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
        note(`in  ..${key.slice(-2)} ${JSON.stringify(input.slice(0, 40))}`);
        let screen: string;
        // Texts to other people leave only after the caller presses 1 on a screen this code drew.
        if (cfg.drafts?.pending(key)?.prompted) {
          if (input === "1") { await cfg.send(from, await cfg.drafts.confirm(key)); return; }
          cfg.drafts.cancel(key);
          if (input === "2") { await cfg.send(from, "Cancelled. Nothing was sent."); return; }
        }
        if (fresh && /^[\d*#]+$/.test(input)) {
          // A digit that answers a menu from an expired conversation must not pick from the new one.
          const menu = await c.session.handle(null);
          screen = fit(`Session ended.\n${menu}`, menu);
        } else if (fresh && (!input || GREETING.test(input))) {
          // The first text of a conversation also names the keys the menus never mention.
          const menu = await c.session.handle(null);
          screen = fit(`${menu}\n${HINT}`, menu);
        } else screen = await c.session.handle(input);
        const draft = cfg.drafts?.pending(key);
        if (draft && !draft.prompted) {
          draft.prompted = true;
          for (const part of confirmScreens(draft)) await cfg.send(from, part);
          return;
        }
        await cfg.send(from, screen);
        note(`out ..${key.slice(-2)} ${JSON.stringify(screen.slice(0, 60))}`);
      })
      .catch((err) => console.error("sms", String(err?.message ?? err)));
    return c.queue;
  }

  /**
   * A text the caller did not just ask for: a reminder, or a scheduled question's answer.
   * A question runs in the caller's own conversation, so a digit they reply with picks from it.
   */
  function push(to: string, item: { note: string } | { question: string; heading?: string }): Promise<void> {
    if ("note" in item) return cfg.send(to, toGsm7(item.note).slice(0, 160)).catch((err) => console.error("sms", err));
    const key = keyOf(to);
    let chat = chats.get(key);
    if (!chat) chats.set(key, (chat = { session: cfg.newSession(key, to), queue: Promise.resolve() }));
    const c = chat;
    c.queue = c.queue
      .then(async () => {
        const screen = await c.session.question(item.question);
        // Nobody is at the phone to confirm, so a scheduled answer cannot text other people.
        if (!cfg.drafts?.pending(key)?.prompted) cfg.drafts?.cancel(key);
        await cfg.send(to, screen);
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
    if (!isPhone(from) || (cfg.self && sameNumber(cfg.self, from))) return 200;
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
You can draft texts to other people for the caller with send_texts, for example each friend's share of a bill. Ask for the phone numbers if you do not have them (a text Input, numbers separated by spaces). Draft only when the caller asked for it, one short message per person, with no links. The phone then asks the caller to confirm, so never say a text was sent: say it is ready to send. If a number is refused, say that the owner of this service has not approved it.`;

const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?/gi;
const DRAFT_TTL = 10 * 60_000;
/** Words that pointed at a link ("pay at", "or", "visit") and mean nothing once it is gone. */
const POINTER = /^(at|on|via|to|or|and|here|visit|see|from|link|using|through)[:,]?$/i;

/** Removes links, and the words left dangling around them, so the text still reads as a sentence. */
export function withoutLinks(text: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  const gone = words.map((w) => { LINK.lastIndex = 0; return LINK.test(w); });
  if (!gone.includes(true)) return words.join(" ");
  for (let i = 0; i < words.length; i++) {
    if (!gone[i] || !(LINK.lastIndex = 0, LINK.test(words[i]))) continue;
    for (let j = i - 1; j >= 0 && (gone[j] || POINTER.test(words[j])); j--) gone[j] = true;
  }
  return words.filter((_w, i) => !gone[i]).join(" ");
}

/**
 * Lets the model prepare texts to people other than the caller. Nothing leaves until the
 * caller presses 1 on a confirmation screen, and only numbers on the owner's allow list can
 * be reached, so neither a web page nor a stranger can make the service message anyone.
 */
export function textDrafts(cfg: { send: (to: string, text: string) => Promise<void>; allow: string[]; spend: () => boolean }): TextDrafts {
  const drafts = new Map<string, Draft>();
  const pending = (key: string) => {
    const d = drafts.get(key);
    if (d && Date.now() - d.at > DRAFT_TTL) { drafts.delete(key); return undefined; }
    return d;
  };
  const tool: Tool = {
    name: "send_texts",
    acts: true,
    description: "Draft texts to up to 5 other people on the caller's behalf, such as each friend's share of a bill. The caller confirms on the phone before anything is sent. Each message should stand alone: the reader has not seen this conversation.",
    parameters: {
      type: "object",
      properties: {
        texts: {
          type: "array",
          maxItems: 5,
          items: { type: "object", properties: { to: { type: "string", description: "Phone number" }, text: { type: "string", description: "The message, under 120 characters, no links" } }, required: ["to", "text"] },
        },
      },
      required: ["texts"],
    },
    available: (who) => who?.channel === "sms" && Boolean(who.address) && cfg.allow.length > 0,
    label: (a) => `Draft texts to ${Array.isArray(a.texts) ? a.texts.length : 0} people`,
    async run(a, _signal, who) {
      if (!who?.address) return "No caller.";
      const out: string[] = [], items: Draft["items"] = [];
      for (const item of (Array.isArray(a.texts) ? a.texts : []).slice(0, 5)) {
        const to = String(item?.to ?? "").trim();
        // A link in a text from a friend's number is how a scam travels, so none go out.
        const text = withoutLinks(String(item?.text ?? ""));
        if (!to || !text) { out.push(`${to || "?"}: skipped, number or message missing`); continue; }
        if (sameNumber(to, who.address)) { out.push(`${to}: skipped, that is the caller's own number`); continue; }
        const approved = cfg.allow.find((n) => sameNumber(n, to));
        if (!approved) { out.push(`${to}: refused, not an approved number`); continue; }
        // The reader is told who asked, and gets the approved spelling of their number.
        items.push({ to: approved, text: toGsm7(`From ${who.address}: ${text}`).slice(0, 160) });
        out.push(`${to}: ready`);
      }
      if (items.length) drafts.set(keyOf(who.address), { items, at: Date.now(), prompted: false });
      return (out.join("\n") || "Nothing to send.") + (items.length ? "\nNothing is sent yet. The phone now asks the caller to press 1 to send. Say the texts are ready, not sent." : "");
    },
  };
  return {
    tool,
    pending,
    cancel: (key) => void drafts.delete(key),
    async confirm(key) {
      const d = pending(key);
      drafts.delete(key);
      if (!d) return "Nothing to send.";
      let sent = 0;
      for (const item of d.items) {
        // The list may have changed since the draft, and the day's allowance may be spent.
        if (!cfg.allow.some((n) => sameNumber(n, item.to)) || !cfg.spend()) continue;
        try { await cfg.send(item.to, item.text); sent++; } catch (err: any) { console.error("sms", String(err?.message ?? err)); }
      }
      const n = d.items.length;
      return sent === n ? `Sent to ${n} ${n === 1 ? "person" : "people"}.` : `Sent to ${sent} of ${n}. The rest could not be sent.`;
    },
  };
}
