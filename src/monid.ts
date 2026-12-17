// Live data through Monid (https://monid.ai): one key, many data APIs.
// The model gets three tools. `web_search` is the quick path. `find_data` and
// `run_data` let it discover and call any other endpoint Monid lists, such as
// weather, flights or exchange rates, without this server knowing them ahead of time.

import type { Tool } from "./llm.js";

export interface MonidConfig {
  apiKey: string;
  baseUrl?: string;
  /** Endpoints that cost more than this per call are hidden from the model. */
  maxUsdPerCall?: number;
}

/** Listed price of search1api /search, per call. */
const WEB_SEARCH_USD = 0.001;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + " ...[cut]" : s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function monidTools(cfg: MonidConfig): Tool[] {
  const base = (cfg.baseUrl ?? "https://api.monid.ai").replace(/\/$/, "");
  const cap = cfg.maxUsdPerCall ?? 0.06;
  const headers = { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` };
  /** Endpoints that find_data offered. run_data accepts no others, so the price cap holds. */
  const offered = new Set<string>();

  async function call(path: string, body: unknown, signal: AbortSignal, method = "POST"): Promise<any> {
    const res = await fetch(base + path, { method, signal, headers, body: method === "POST" ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok) throw new Error(`Monid ${res.status}: ${clip(json?.error?.message ?? json?.message ?? text, 160)}`);
    return json;
  }

  async function run(provider: string, endpoint: string, input: unknown, signal: AbortSignal): Promise<any> {
    let r = await call("/v1/run", { provider, endpoint, input }, signal);
    // Slow providers answer with a run id first.
    for (let i = 0; i < 20 && r?.runId && !["COMPLETED", "FAILED"].includes(r.status); i++) {
      await sleep(1000);
      r = await call(`/v1/runs/${r.runId}`, undefined, signal, "GET");
    }
    if (r?.status === "FAILED") throw new Error(clip(JSON.stringify(r.error ?? r.providerResponse ?? "run failed"), 160));
    return r?.output ?? r;
  }

  const webSearch: Tool = {
    name: "web_search",
    description:
      "Search the live web. Use it for anything that changes or that you are unsure of: news, weather, prices, scores, schedules, opening hours, recent events. Returns titles and snippets.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        recent: { type: "string", enum: ["day", "week", "month"], description: "Only results from this recent window. Omit for any time." },
      },
      required: ["query"],
    },
    label: (a) => `Web search: ${a.query}`,
    async run(a, signal) {
      // One engine answers sooner than the fused default, and a caller is waiting.
      const body: Record<string, unknown> = { query: String(a.query), max_results: 5, search_service: "google" };
      if (a.recent) body.time_range = a.recent;
      const out = await run("search1api", "/search", { body }, signal);
      const rows = (out?.results ?? []).map((r: any) => `- ${r.title}${r.published_date ? ` (${r.published_date})` : ""}: ${clip(String(r.snippet ?? ""), 320)}`);
      return rows.length ? rows.join("\n") : "No results.";
    },
  };

  const findData: Tool = {
    name: "find_data",
    description:
      "Find a specialised live data source when web_search is the wrong fit: weather for a city, flights, exchange rates, stock quotes, maps and places, company or product data. Returns matching sources with the input each one expects. Then call run_data with one of them.",
    parameters: {
      type: "object",
      properties: { need: { type: "string", description: "The data you need, in a few words, such as 'current weather for a city'." } },
      required: ["need"],
    },
    label: (a) => `Find a source: ${a.need}`,
    async run(a, signal) {
      const found = await call("/v1/discover", { query: String(a.need) }, signal);
      const usable = (found?.results ?? [])
        .filter((r: any) => (r?.price?.amount?.value ?? 1) <= cap && r?.metrics?.status !== "down")
        .slice(0, 2);
      if (!usable.length) return "No suitable source. Use web_search instead.";
      const detailed = await Promise.all(
        usable.map(async (r: any) => {
          const info = await call("/v1/inspect", { provider: r.provider, endpoint: r.endpoint }, signal).catch(() => null);
          offered.add(`${r.provider} ${r.endpoint}`);
          return { provider: r.provider, endpoint: r.endpoint, description: clip(String(r.description ?? ""), 240), input: info?.input ?? "unknown" };
        }),
      );
      return clip(JSON.stringify(detailed), 6000);
    },
  };

  const runData: Tool = {
    name: "run_data",
    description:
      "Call a source that find_data returned. `input` follows that source's input schema and may hold `body`, `queryParams` and `pathParams` objects.",
    parameters: {
      type: "object",
      properties: {
        provider: { type: "string" },
        endpoint: { type: "string" },
        input: { type: "object", description: "For example {\"body\": {\"city\": \"Lisbon\"}}." },
      },
      required: ["provider", "endpoint", "input"],
    },
    label: (a) => `${a.provider}${a.endpoint}`,
    async run(a, signal) {
      if (!offered.has(`${a.provider} ${a.endpoint}`)) return "Unknown source. Call find_data first and use a provider and endpoint from its result.";
      const out = await run(String(a.provider), String(a.endpoint), a.input ?? {}, signal);
      return clip(typeof out === "string" ? out : JSON.stringify(out), 3500);
    },
  };

  // The search endpoint has a fixed listed price, checked against the same cap as discovered sources.
  return WEB_SEARCH_USD <= cap ? [webSearch, findData, runData] : [findData, runData];
}

/** Added to the system prompt when the tools are on. */
export const LIVE_DATA_NOTE = `
You can look things up, and the caller cannot check your answer, so accuracy comes first. Call web_search before answering anything that depends on today (news, weather, prices, scores, schedules, opening hours) and before stating a specific fact you are not sure of: a date, a number, a dose, a law, a record, a person's role. If you could not verify something that matters, say so in a few words. For structured data such as a forecast or an exchange rate you may use find_data then run_data. One lookup is usually enough, because the person waits on a phone line while you look. Then write the openui-lang response. Use the numbers you found. Never mention the tools or the search itself.`;
