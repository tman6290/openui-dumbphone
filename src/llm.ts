// Model access. Any OpenAI-compatible chat completions endpoint works, streamed.

import { readFileSync } from "node:fs";
import type { ChatMessage, Model } from "./session.js";

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  /** Extra request fields, such as reasoning_effort. */
  extra?: Record<string, unknown>;
}

export function openAiCompatible(cfg: ModelConfig): Model {
  return async (messages: ChatMessage[], onText, signal) => {
    const res = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        stream: true,
        messages: [{ role: "system", content: cfg.system }, ...messages],
        ...cfg.extra,
      }),
    });
    if (!res.ok || !res.body) throw new Error(`model HTTP ${res.status}`);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const delta = JSON.parse(data).choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta) onText(delta);
        } catch { /* keep-alive or partial line */ }
      }
    }
  };
}

/**
 * Offline stand-in used when no API key is set: replays recorded OpenUI Lang at
 * model speed so the whole pipeline (streaming included) runs without a network.
 */
export function recorded(): Model {
  const load = (n: string) => readFileSync(new URL(`../fixtures/${n}.oui`, import.meta.url), "utf8");
  return async (messages, onText, signal) => {
    const last = messages[messages.length - 1]?.content.toLowerCase() ?? "";
    let reply: string;
    if (last.includes("<context>") && last.includes("total")) reply = splitReply(last);
    else if (/bill|split/.test(last)) reply = load("bill");
    else if (/tokyo|weekend|trip|plan/.test(last)) reply = load("tokyo");
    else reply = load("offline");
    for (const piece of reply.match(/.{1,12}/gs) ?? []) {
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, 25));
      onText(piece);
    }
  };
}

function splitReply(message: string): string {
  const num = (k: string) => Number(message.match(new RegExp(`"${k}":"?([\\d.]+)`))?.[1] ?? 0);
  const total = num("total"), people = Math.max(1, num("people")), tip = num("tip");
  const withTip = total * (1 + tip / 100);
  const each = Math.ceil((withTip / people) * 100) / 100;
  return `root = Stack([title, list, next])
title = TextContent("Each pays ${each.toFixed(2)}", "large-heavy")
list = EntityList([{left: "Bill", right: "${total.toFixed(2)}"}, {left: "Tip ${tip}%", right: "${(withTip - total).toFixed(2)}"}, {left: "Total", right: "${withTip.toFixed(2)}"}, {left: "People", right: "${people}"}])
next = Buttons([Button("Split another", @ToAssistant("Help me split a dinner bill between friends"))])
`;
}
