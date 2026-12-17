// Things the assistant can do beyond answering: text the caller later, run a question on a
// schedule, and remember facts about the caller. A keypad phone cannot run an app in the
// background, so the server keeps the clock and the memory, and SMS carries the result.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Tool } from "./llm.js";
import type { CallerContext } from "./session.js";

export interface Job {
  id: number;
  /** Who it belongs to and where it goes: the caller's key and address. */
  user: string;
  address: string;
  channel: CallerContext["channel"];
  /** "note" sends the text as written. "question" asks the assistant and sends its answer. */
  kind: "note" | "question";
  text: string;
  due: number;
  daily: boolean;
  /** Daily jobs stop after this many runs, so a forgotten one does not text for ever. */
  runsLeft: number;
}

interface Data {
  nextId: number;
  jobs: Job[];
  facts: Record<string, string[]>;
}

export interface AgentConfig {
  /** JSON file that survives a restart. Leave out to keep everything in memory. */
  file?: string;
  /** IANA zone the callers live in, such as "Europe/Lisbon". Times they give are read in it. */
  timeZone?: string;
  now?: () => number;
  maxJobsPerUser?: number;
  maxFactsPerUser?: number;
}

const MINUTE = 60_000;
const MAX_AHEAD_MINUTES = 7 * 24 * 60;
const DAILY_RUNS = 14;
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export class Agent {
  private data: Data = { nextId: 1, jobs: [], facts: {} };
  private readonly now: () => number;
  readonly timeZone: string;
  private readonly maxJobs: number;
  private readonly maxFacts: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(private cfg: AgentConfig = {}) {
    this.now = cfg.now ?? Date.now;
    this.timeZone = validZone(cfg.timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.maxJobs = cfg.maxJobsPerUser ?? 5;
    this.maxFacts = cfg.maxFactsPerUser ?? 10;
    if (cfg.file && existsSync(cfg.file)) {
      try { this.data = { ...this.data, ...JSON.parse(readFileSync(cfg.file, "utf8")) }; } catch { /* a damaged file starts empty */ }
    }
  }

  private save() {
    if (!this.cfg.file) return;
    mkdirSync(dirname(this.cfg.file), { recursive: true });
    const tmp = this.cfg.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.cfg.file);
  }

  // ----- clock -----

  /** "Thu 17 Dec 2026, 13:05" in the callers' zone, for the model. */
  clock(at = this.now()): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: this.timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
  }

  private timeOfDay(at: number): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
  }

  /** The next moment the wall clock in the callers' zone reads HH:MM. */
  private nextAt(hhmm: string): number | null {
    const m = /^(\d{1,2})[:.h](\d{2})$/.exec(hhmm.trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    const [h, min] = this.timeOfDay(this.now()).split(":").map(Number);
    let ahead = Number(m[1]) * 60 + Number(m[2]) - (h * 60 + min);
    if (ahead <= 0) ahead += 24 * 60;
    return Math.floor(this.now() / MINUTE) * MINUTE + ahead * MINUTE;
  }

  // ----- jobs -----

  jobsOf(user: string): Job[] {
    return this.data.jobs.filter((j) => j.user === user).sort((a, b) => a.due - b.due);
  }

  schedule(who: CallerContext, args: { in_minutes?: unknown; at_time?: unknown; repeat_daily?: unknown; kind?: unknown; text?: unknown }): string {
    if (!who.user || !who.address || who.channel === "ussd") return "This phone line cannot receive a text later. Say so, and suggest they text the SMS number instead.";
    const text = clip(args.text, 300);
    if (!text) return "Nothing to send. Ask what the message should say.";
    if (this.jobsOf(who.user).length >= this.maxJobs) return `This caller already has ${this.maxJobs} scheduled items. Offer to cancel one first.`;
    let due: number | null = null;
    if (typeof args.at_time === "string" && args.at_time) due = this.nextAt(args.at_time);
    else if (Number(args.in_minutes) >= 1) due = this.now() + Math.min(Number(args.in_minutes), MAX_AHEAD_MINUTES) * MINUTE;
    if (!due) return "No valid time. Give in_minutes (1 or more) or at_time as HH:MM in 24-hour form.";
    const daily = args.repeat_daily === true;
    const job: Job = { id: this.data.nextId++, user: who.user, address: who.address, channel: who.channel, kind: args.kind === "question" ? "question" : "note", text, due, daily, runsLeft: daily ? DAILY_RUNS : 1 };
    this.data.jobs.push(job);
    this.save();
    return `Scheduled as item ${job.id}. It will arrive ${this.clock(due)}${daily ? ` and daily after that, for ${DAILY_RUNS} days` : ""}. Tell the caller that time.`;
  }

  list(who: CallerContext): string {
    const jobs = who.user ? this.jobsOf(who.user) : [];
    if (!jobs.length) return "Nothing is scheduled for this caller.";
    return jobs.map((j) => `item ${j.id}: ${j.daily ? "daily " : ""}${this.clock(j.due)} - ${j.kind === "question" ? "answer: " : ""}${j.text}`).join("\n");
  }

  cancel(who: CallerContext, id: unknown): string {
    const i = this.data.jobs.findIndex((j) => j.user === who.user && j.id === Number(id));
    if (i < 0) return "No such item for this caller. Use list_scheduled to see the item numbers.";
    this.data.jobs.splice(i, 1);
    this.save();
    return "Cancelled.";
  }

  /** Jobs whose time has come. A daily job moves to tomorrow, a single one is removed. */
  takeDue(): Job[] {
    const now = this.now();
    const due = this.data.jobs.filter((j) => j.due <= now);
    if (!due.length) return [];
    for (const j of due) {
      j.runsLeft--;
      if (j.daily && j.runsLeft > 0) { while (j.due <= now) j.due += 24 * 60 * MINUTE; }
      else this.data.jobs.splice(this.data.jobs.indexOf(j), 1);
    }
    this.save();
    return due.map((j) => ({ ...j }));
  }

  /** Checks the clock every few seconds and hands each due job to `deliver`. */
  start(deliver: (job: Job) => void, everyMs = 5000) {
    this.stop();
    this.timer = setInterval(() => { for (const job of this.takeDue()) { try { deliver(job); } catch (err) { console.error("agent", err); } } }, everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ----- memory -----

  factsOf(user: string | null | undefined): string[] {
    return (user && this.data.facts[user]) || [];
  }

  remember(who: CallerContext, fact: unknown): string {
    const text = clip(fact, 120);
    if (!who.user || !text) return "Nothing to remember.";
    const facts = (this.data.facts[who.user] ??= []);
    if (!facts.includes(text)) facts.push(text);
    while (facts.length > this.maxFacts) facts.shift();
    this.save();
    return "Saved. It will be known on their next call too.";
  }

  forget(who: CallerContext): string {
    if (who.user) delete this.data.facts[who.user];
    this.save();
    return "Everything remembered about this caller is erased.";
  }

  /** Lines added to the system prompt for one caller: the time, and what is known about them. */
  briefing(who: CallerContext | undefined): string {
    const facts = this.factsOf(who?.user);
    // The zone's name is left out: a city in it would steer answers toward one country.
    return `Now, on the caller's clock: ${this.clock()}.` + (facts.length ? `\nKnown about this caller, from earlier calls: ${facts.join("; ")}.` : "");
  }

  // ----- tools -----

  tools(): Tool[] {
    const canText = (who?: CallerContext) => Boolean(who?.user && who.address && who.channel !== "ussd");
    const known = (who?: CallerContext) => Boolean(who?.user);
    return [
      {
        name: "schedule",
        description:
          "Send this caller a text message later. kind \"note\" sends `text` as written: a reminder. kind \"question\" asks you `text` at that time and sends your fresh answer: use it for things that change, such as \"weather in Lisbon today\" every morning. Give in_minutes, or at_time as HH:MM (24-hour, caller's local time).",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["note", "question"] },
            text: { type: "string", description: "The reminder to send, or the question to answer at that time." },
            in_minutes: { type: "number", description: "Minutes from now." },
            at_time: { type: "string", description: "Clock time HH:MM. The next time the clock reads it." },
            repeat_daily: { type: "boolean", description: "Repeat every day at that time." },
          },
          required: ["kind", "text"],
        },
        available: canText,
        label: (a) => `Schedule: ${clip(a.text, 40)}`,
        run: async (a, _signal, who) => (who ? this.schedule(who, a) : "No caller."),
      },
      {
        name: "list_scheduled",
        description: "List this caller's scheduled reminders and questions with their item numbers.",
        parameters: { type: "object", properties: {} },
        available: canText,
        label: () => "Check the schedule",
        run: async (_a, _signal, who) => (who ? this.list(who) : "No caller."),
      },
      {
        name: "cancel_scheduled",
        description: "Cancel one scheduled item by its item number.",
        parameters: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
        available: canText,
        label: (a) => `Cancel item ${a.id}`,
        run: async (a, _signal, who) => (who ? this.cancel(who, a.id) : "No caller."),
      },
      {
        name: "remember",
        description: "Save one short fact about this caller for future calls, when they ask you to remember something or state a lasting detail: their city, name, diet, language.",
        parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] },
        available: known,
        label: (a) => `Remember: ${clip(a.fact, 40)}`,
        run: async (a, _signal, who) => (who ? this.remember(who, a.fact) : "No caller."),
      },
      {
        name: "forget_all",
        description: "Erase everything remembered about this caller, when they ask.",
        parameters: { type: "object", properties: {} },
        available: known,
        label: () => "Forget this caller",
        run: async (_a, _signal, who) => (who ? this.forget(who) : "No caller."),
      },
    ];
  }
}

function validZone(zone: string | undefined): string | null {
  if (!zone) return null;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return zone; } catch { return null; }
}

/** Added to the system prompt when these tools are on. */
export const AGENT_NOTE = `
You can act for the caller, not only answer:
- "Remind me..." or "text me at...": call schedule. After it succeeds, confirm with the exact arrival time in one short screen.
- "Every morning tell me..." or anything that needs fresh facts later: schedule with kind "question" and repeat_daily.
- A lasting detail about the caller, or "remember that...": call remember. Use what you know about them without being asked, for example their city for weather.
- Never claim a reminder is set unless schedule returned success.`;
