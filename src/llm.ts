// Model access. Any OpenAI-compatible chat completions endpoint works, streamed.

import { readFileSync } from "node:fs";
import type { ChatMessage, Model, ToolEvent } from "./session.js";

/** Something the model may call while it writes an answer, such as a live data lookup. */
export interface Tool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  /** Short description of one call, for the simulator's side panel. */
  label?(args: Record<string, any>): string;
  run(args: Record<string, any>, signal: AbortSignal): Promise<string>;
}

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  /** Extra request fields, such as reasoning_effort. */
  extra?: Record<string, unknown>;
  tools?: Tool[];
}

const MAX_TOOL_ROUNDS = 3;

export function openAiCompatible(cfg: ModelConfig): Model {
  const tools = cfg.tools?.length
    ? cfg.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }))
    : undefined;

  return async (history: ChatMessage[], onText, signal, onTool) => {
    const messages: any[] = [{ role: "system", content: cfg.system }, ...history];
    for (let round = 0; ; round++) {
      const res = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        // After the last allowed round the model must answer with what it has.
        body: JSON.stringify({ model: cfg.model, stream: true, messages, ...(tools && round < MAX_TOOL_ROUNDS ? { tools } : {}), ...cfg.extra }),
      });
      if (!res.ok || !res.body) throw new Error(`model HTTP ${res.status}`);

      const calls: { id: string; name: string; args: string }[] = [];
      let content = "";
      const decoder = new TextDecoder();
      let buf = "";
      read: for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") break read;
          let delta: any;
          try { delta = JSON.parse(data).choices?.[0]?.delta; } catch { continue; /* keep-alive or partial line */ }
          if (typeof delta?.content === "string" && delta.content) { content += delta.content; onText(delta.content); }
          for (const tc of delta?.tool_calls ?? []) {
            const call = (calls[tc.index ?? 0] ??= { id: "", name: "", args: "" });
            if (tc.id) call.id = tc.id;
            if (tc.function?.name) call.name += tc.function.name;
            if (tc.function?.arguments) call.args += tc.function.arguments;
          }
        }
      }

      const pending = calls.filter((c) => c?.name);
      if (!pending.length) return;
      messages.push({
        role: "assistant",
        content: content || null,
        tool_calls: pending.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } })),
      });
      // Lookups of one round run side by side: the caller is waiting on a phone.
      const results = await Promise.all(
        pending.map(async (c) => {
          const tool = cfg.tools?.find((t) => t.name === c.name);
          const event: ToolEvent = { name: c.name, label: c.name, status: "running", ms: 0 };
          const started = Date.now();
          let result: string;
          try {
            const args = JSON.parse(c.args || "{}");
            event.label = tool?.label?.(args) ?? c.name;
            onTool?.(event);
            result = tool ? await tool.run(args, signal) : `Unknown tool ${c.name}`;
            event.status = "done";
          } catch (err: any) {
            result = `Tool failed: ${String(err?.message ?? err).slice(0, 200)}`;
            event.status = "failed";
          }
          event.ms = Date.now() - started;
          onTool?.(event);
          return result;
        }),
      );
      pending.forEach((c, i) => messages.push({ role: "tool", tool_call_id: c.id, content: results[i] }));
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
