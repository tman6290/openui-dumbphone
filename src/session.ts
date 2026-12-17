// One phone call into the service. Holds the conversation, the current OpenUI
// response, and where on it the caller is standing.

import { createRendererRuntime, type RendererRuntime } from "@openuidev/lang-core/runtime";
import { compile } from "./compile.js";
import type { Block, FieldSpec, FormSpec, Screen } from "./ir.js";
import { FOOTER_RESERVE, footer, paginate, type Item, type Page } from "./layout.js";
import { markdownToLines } from "./markdown.js";
import { gsmLength, toGsm7 } from "./gsm.js";
import { parseEntry } from "./validate.js";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** Streams one assistant reply. Call onText with each new piece of OpenUI Lang. */
export type Model = (messages: ChatMessage[], onText: (delta: string) => void, signal: AbortSignal, onTool?: (event: ToolEvent) => void, who?: CallerContext) => Promise<void>;

/** Who is on the line. Tools that act for a caller (reminders, memory) need to know. */
export interface CallerContext {
  /** Stable key for this person: their phone number, or the simulator's handset id. */
  user: string | null;
  /** Where a later text goes. */
  address: string | null;
  channel: "sms" | "simulator" | "ussd";
}

/** One live data lookup the model made while answering. The same object is updated when it ends. */
export interface ToolEvent {
  name: string;
  label: string;
  status: "running" | "done" | "failed";
  ms: number;
}

export interface SessionConfig {
  library: any;
  model: Model;
  /** OpenUI Lang shown when the call starts. */
  home: string;
  /** Characters per screen. GSM USSD carries 182; 160 is safe on every network. */
  limit?: number;
  /** How long one keypress may wait for the model before a partial screen is sent. */
  deadlineMs?: number;
  /** Asked before each model call. A string refuses the question and is shown to the caller. */
  gate?: () => string | null;
  who?: CallerContext;
}

/** One screen holds 160 characters, so nothing a caller types needs to be longer. */
export const MAX_INPUT = 160;
/** Turns of conversation sent to the model with each question. */
const MAX_TURNS = 6;

type ScreenFrame = { t: "screen"; path: number[]; page: number };
type FormFrame = { t: "form"; path: number[]; step: number; page: number; sub: number; pending?: string; auto?: boolean };
type Frame = ScreenFrame | FormFrame;

type Ref =
  | { r: "block"; index: number }
  | { r: "pick"; value: string }
  | { r: "toggle"; value: string }
  | { r: "done" }
  | { r: "button"; index: number };

function siteOf(link: string): string {
  try { return new URL(/^[a-z]+:/i.test(link) ? link : "https://" + link).hostname.slice(0, 60); } catch { return "not shown"; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Session {
  history: ChatMessage[] = [];
  /** OpenUI Lang of the response on screen. */
  src = "";
  streaming = false;
  failed: string | null = null;
  /** Live data lookups made for the response on screen. */
  tools: ToolEvent[] = [];
  /** Earlier responses, for Back at the top of an answer. */
  private past: string[] = [];
  private rt!: RendererRuntime;
  private stack: Frame[] = [];
  private events: any[] = [];
  private abort: AbortController | null = null;
  private notice = "";
  /** Form values and $state of the response on screen, as the OpenUI runtime reports them. */
  state: Record<string, unknown> = {};
  readonly limit: number;
  private readonly deadlineMs: number;
  /** How long the reply in progress may wait. A carrier gateway is strict; SMS and the simulator are patient. */
  private waitMs = 0;
  lastSeen = Date.now();

  constructor(private cfg: SessionConfig) {
    this.limit = cfg.limit ?? 160;
    this.deadlineMs = cfg.deadlineMs ?? 4500;
    this.show(cfg.home);
  }

  get atHome(): boolean {
    return this.history.length === 0;
  }

  // ----- response lifecycle -----

  private mountRuntime() {
    this.rt?.unmount();
    this.events = [];
    this.state = {};
    this.rt = createRendererRuntime({
      library: this.cfg.library,
      callbacks: () => ({
        onAction: (e: any) => this.events.push(e),
        onStateUpdate: (state: Record<string, unknown>) => { this.state = state; },
        onError: () => {},
      }),
    });
    this.stack = [{ t: "screen", path: [], page: 0 }];
  }

  /** Put a finished OpenUI document on screen. */
  private show(src: string) {
    this.abort?.abort();
    this.src = src;
    this.streaming = false;
    this.failed = null;
    this.tools = [];
    this.mountRuntime();
  }

  goHome() {
    this.history = [];
    this.past = [];
    this.show(this.cfg.home);
  }

  /** Send a message to the model and start streaming its OpenUI reply. */
  ask(message: string, context?: unknown) {
    const refusal = this.cfg.gate?.();
    if (refusal) { this.notice = refusal; return; }
    this.abort?.abort();
    if (!this.atHome && !this.streaming && !this.failed) this.past.push(this.src);
    const content = context === undefined ? message : `${message}\n\n<context>${JSON.stringify(context)}</context>`;
    // A reply that never finished is not part of the conversation.
    if (this.history.at(-1)?.role === "user") this.history.pop();
    this.history.push({ role: "user", content });
    this.src = "";
    this.streaming = true;
    this.failed = null;
    const tools: ToolEvent[] = (this.tools = []);
    this.mountRuntime();
    const abort = (this.abort = new AbortController());
    // Old turns are left out, so a long call does not grow every request.
    let messages = this.history.slice(-MAX_TURNS);
    if (messages[0]?.role === "assistant") messages = messages.slice(1);
    const run = () => {
      let buffer = "";
      this.src = "";
      tools.length = 0;
      return this.cfg.model(messages, (delta) => {
        if (abort.signal.aborted) return;
        buffer += delta;
        this.src = stripFence(buffer);
      }, abort.signal, (event) => {
        if (!abort.signal.aborted && !tools.includes(event)) tools.push(event);
      }, this.cfg.who);
    };
    run()
      // One retry covers a dropped connection or a stalled stream.
      .catch((err) => { if (abort.signal.aborted || err?.noRetry) throw err; return run(); })
      .then(() => {
        if (abort.signal.aborted) return;
        this.streaming = false;
        this.history.push({ role: "assistant", content: this.src });
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        console.error(new Date().toISOString(), "model:", String(err?.message ?? err).slice(0, 300));
        // Leave something to press: the same question again, or back.
        this.streaming = false;
        this.failed = "no answer";
        const text = String(err?.message);
        const why = /quota|free-model|credit|429/i.test(text) ? "The AI has used up its allowance for today."
          : /fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|UND_ERR/i.test(text) ? "The server could not reach the AI. Check its internet."
          : "The AI service may be busy.";
        this.src = `root = Stack([msg, again])\nmsg = TextContent("No answer came back. ${why}")\nagain = Buttons([Button("Try again", @ToAssistant(${JSON.stringify(message)}))])\n`;
      });
  }

  // ----- tree access -----

  private render() {
    const { view, tree } = this.rt.render(this.src || null, this.streaming);
    this.rt.mount();
    this.rt.commit();
    return { view, root: tree.root };
  }

  private rootScreen(): Screen {
    const { root } = this.render();
    const budget = this.limit - FOOTER_RESERVE;
    if (root) return compile(root, budget, !this.streaming);
    // The model answered in prose. Show it anyway.
    if (!this.streaming && this.src.trim()) return { blocks: markdownToLines(this.src).map((text) => ({ k: "text", text })) };
    return { blocks: [] };
  }

  private screenAt(root: Screen, path: number[]): Screen | null {
    let s = root;
    for (const i of path) {
      const b = s.blocks[i];
      if (!b || b.k !== "link") return null;
      s = b.screen;
    }
    return s;
  }

  private formAt(root: Screen, path: number[]): FormSpec | null {
    const parent = this.screenAt(root, path.slice(0, -1));
    const b = parent?.blocks[path[path.length - 1]];
    return b && b.k === "form" ? b.form : null;
  }

  // ----- pages -----

  private screenPages(screen: Screen): Page<Ref>[] {
    const items: Item<Ref>[] = [];
    if (screen.title) items.push({ text: screen.title });
    screen.blocks.forEach((b, index) => {
      if (b.k === "text") items.push({ text: b.text });
      // "1) Tsukiji" already says its number; the option digit replaces it.
      else items.push({ option: b.label.replace(/^\d+\)\s+/, ""), ref: { r: "block", index } });
    });
    return paginate(items, { limit: this.limit });
  }

  private fieldValue(form: FormSpec, f: FieldSpec): unknown {
    const v = this.render().view.getFieldValue(form.name, f.name);
    return v === undefined ? f.defaultValue : v;
  }

  private setField(form: FormSpec, f: FieldSpec, value: unknown) {
    this.render().view.setFieldValue(form.name, f.componentType, f.name, value);
  }

  private selected(form: FormSpec, f: FieldSpec): Set<string> {
    const v = this.fieldValue(form, f);
    if (Array.isArray(v)) return new Set(v.map(String));
    if (v && typeof v === "object") return new Set(Object.entries(v).filter(([, on]) => on).map(([k]) => k));
    return new Set();
  }

  private describe(form: FormSpec, f: FieldSpec): string {
    const v = this.fieldValue(form, f);
    const label = (val: string) => f.options?.find((o) => o.value === val)?.label ?? val;
    if (v === undefined || v === null || v === "") return "-";
    if (f.kind === "multi") return [...this.selected(form, f)].map(label).join(", ") || "-";
    if (f.kind === "choice") return label(String(v));
    if (Array.isArray(v)) return v.join(", ");
    if (typeof v === "object") return Object.values(v).join(" to ");
    return String(v);
  }

  private formPages(form: FormSpec, frame: FormFrame): Page<Ref>[] {
    const items: Item<Ref>[] = [];
    if (frame.step >= form.fields.length) {
      // Review, then the form's own buttons.
      for (const f of form.fields) items.push({ text: `${f.label}: ${this.describe(form, f)}` });
      form.buttons.forEach((b, index) => items.push({ option: b.label, ref: { r: "button", index } }));
      return paginate(items, { limit: this.limit });
    }
    const f = form.fields[frame.step];
    const optional = !f.rules.required;
    let head = f.label.replace(/[:?]\s*$/, "");
    if (f.kind === "daterange") head += frame.sub === 0 ? " (from)" : " (to)";
    const tips: string[] = [];
    if (f.hint) tips.push(f.hint);
    if (f.kind === "date" || f.kind === "daterange") tips.push("DDMMYYYY");
    if (f.kind === "number" && typeof f.rules.min === "number" && typeof f.rules.max === "number") tips.push(`${f.rules.min}-${f.rules.max}`);
    if (f.kind === "multi") tips.push("pick any");
    const step = form.fields.length > 1 ? `${frame.step + 1}/${form.fields.length} ` : "";
    items.push({ text: `${step}${head}${tips.length ? ` (${tips.join(", ")})` : ""}${f.kind === "choice" || f.kind === "multi" ? ":" : "?"}` });
    if (f.kind === "choice") {
      for (const o of f.options ?? []) items.push({ option: o.label, ref: { r: "pick", value: o.value } });
    } else if (f.kind === "multi") {
      const on = this.selected(form, f);
      for (const o of f.options ?? []) items.push({ option: `${on.has(o.value) ? "[x]" : "[ ]"} ${o.label}`, ref: { r: "toggle", value: o.value } });
      items.push({ option: "Done", ref: { r: "done" } });
    }
    if (optional && f.kind !== "multi") items.push({ text: "#.Skip" });
    return paginate(items, { limit: this.limit });
  }

  // ----- input -----

  private async fire(label: string, formName: string | undefined, action: unknown) {
    this.events = [];
    const { view } = this.render();
    await view.triggerAction(label, formName, action as any);
    const events = this.events;
    this.events = [];
    const talk = events.find((e) => e.type === "continue_conversation");
    const url = events.find((e) => e.type === "open_url");
    // A keypad phone cannot open a link. Show where it points, and only the site name:
    // a full address could carry anything a looked-up page planted in the answer.
    if (url?.params?.url) this.notice = `Link: ${siteOf(String(url.params.url))}`;
    if (talk) {
      const form = simplifyFormState(talk.formState);
      const params = talk.params && Object.keys(talk.params).length ? talk.params : undefined;
      const context = form || params ? { ...(form ? { form } : {}), ...(params ? { params } : {}) } : undefined;
      this.ask(talk.humanFriendlyMessage || label, context);
    }
  }

  private back() {
    const top = this.stack[this.stack.length - 1];
    if (top.page > 0) { top.page--; return; }
    if (this.stack.length > 1) { this.stack.pop(); return; }
    if (this.past.length) {
      // Top of an answer: return to the answer before it.
      const prev = this.past.pop()!;
      this.history = this.history.slice(0, this.streaming || this.failed ? -1 : -2);
      this.show(prev);
      return;
    }
    if (!this.atHome) this.goHome();
  }

  private async onScreenInput(root: Screen, frame: ScreenFrame, input: string) {
    const screen = this.screenAt(root, frame.path);
    if (!screen) { this.stack = [{ t: "screen", path: [], page: 0 }]; return; }
    const pages = this.screenPages(screen);
    const page = pages[Math.min(frame.page, pages.length - 1)];
    if (input === "9") {
      if (frame.page < pages.length - 1) frame.page++;
      return;
    }
    const n = /^[1-8]$/.test(input) ? Number(input) : 0;
    const ref = n ? page.options[n - 1] : undefined;
    if (ref && ref.r === "block") {
      const block = screen.blocks[ref.index] as Block;
      if (block.k === "link") this.stack.push({ t: "screen", path: [...frame.path, ref.index], page: 0 });
      else if (block.k === "form") this.stack.push({ t: "form", path: [...frame.path, ref.index], step: 0, page: 0, sub: 0 });
      else if (block.k === "action") await this.fire(block.label, block.formName, block.action);
      return;
    }
    // Anything that is not a key on the menu is a new question for the model: "2+2", "ok", "why".
    if (!/^[\d*#]*$/.test(input)) { this.ask(input); return; }
    this.notice = "Not an option.";
  }

  private async onFormInput(root: Screen, frame: FormFrame, input: string) {
    const form = this.formAt(root, frame.path);
    if (!form) { this.stack.pop(); return; }
    const pages = this.formPages(form, frame);
    const page = pages[Math.min(frame.page, pages.length - 1)];
    const n = /^[1-8]$/.test(input) ? Number(input) : 0;
    const ref = n ? page.options[n - 1] : undefined;
    const advance = () => {
      frame.step++; frame.page = 0; frame.sub = 0; frame.pending = undefined;
      // A lone input outside a form has no buttons: setting it is the whole job.
      if (frame.step >= form.fields.length && !form.buttons.length) this.stack.pop();
    };

    if (frame.step >= form.fields.length) {
      if (ref?.r === "button") {
        const b = form.buttons[ref.index];
        this.stack.pop();
        await this.fire(b.label, form.name, b.action);
      } else if (input === "9" && frame.page < pages.length - 1) frame.page++;
      else this.notice = "Not an option.";
      return;
    }

    const f = form.fields[frame.step];
    if (f.kind === "choice" || f.kind === "multi") {
      if (input === "9" && frame.page < pages.length - 1) { frame.page++; return; }
      if (input === "#" && !f.rules.required && f.kind === "choice") { advance(); return; }
      if (ref?.r === "pick") { this.setField(form, f, ref.value); advance(); return; }
      if (ref?.r === "toggle") {
        const on = this.selected(form, f);
        on.has(ref.value) ? on.delete(ref.value) : on.add(ref.value);
        const all = (f.options ?? []).map((o) => o.value);
        this.setField(form, f, f.multiShape === "array" ? all.filter((v) => on.has(v)) : Object.fromEntries(all.map((v) => [v, on.has(v)])));
        return;
      }
      if (ref?.r === "done") {
        if (f.rules.required && !this.selected(form, f).size) this.notice = "Pick at least one.";
        else advance();
        return;
      }
      this.notice = "Not an option.";
      return;
    }

    if (input === "#" && !f.rules.required) { advance(); return; }
    const parsed = parseEntry(f, input);
    if ("error" in parsed) { this.notice = parsed.error + "."; return; }
    if (f.kind === "daterange") {
      if (frame.sub === 0) { frame.pending = String(parsed.value); frame.sub = 1; return; }
      this.setField(form, f, { from: frame.pending, to: parsed.value });
    } else this.setField(form, f, parsed.value);
    advance();
  }

  private formBack(frame: FormFrame) {
    if (frame.page > 0) frame.page--;
    else if (frame.sub > 0) frame.sub = 0;
    else if (frame.step > 0) frame.step--;
    else {
      this.stack.pop();
      // The form opened by itself, so leaving it means leaving its screen too.
      if (frame.auto) this.back();
    }
  }

  /** Free-entry prompts take "0" as a value when the field is a number. */
  private zeroIsValue(root: Screen, frame: Frame): boolean {
    if (frame.t !== "form") return false;
    const form = this.formAt(root, frame.path);
    const f = form?.fields[frame.step];
    return !!f && f.kind === "number";
  }

  // ----- the one entry point -----

  /** Handle one reply from the handset (null when the call has just connected) and return the next screen. */
  async handle(input: string | null, waitMs = this.deadlineMs): Promise<string> {
    this.lastSeen = Date.now();
    const started = Date.now();
    this.waitMs = waitMs;
    this.notice = "";
    const text = (input?.trim() ?? "").slice(0, MAX_INPUT);
    if (text) {
      const root = this.rootScreen();
      const top = this.stack[this.stack.length - 1];
      if (text === "00") this.goHome();
      else if (text === "0" && !this.zeroIsValue(root, top)) top.t === "form" ? this.formBack(top) : this.back();
      else if (top.t === "form") await this.onFormInput(root, top, text);
      else await this.onScreenInput(root, top, text);
    }
    return this.draw(started);
  }

  /** Ask a question from outside a keypress (a scheduled one) and return the first screen. */
  async question(text: string, waitMs = this.deadlineMs): Promise<string> {
    this.lastSeen = Date.now();
    this.waitMs = waitMs;
    this.notice = "";
    this.ask(text.slice(0, MAX_INPUT * 2));
    return this.draw(Date.now());
  }

  private pagesNow(): { pages: Page<Ref>[]; frame: Frame; numberEntry: boolean } {
    const root = this.rootScreen();
    for (;;) {
      const frame = this.stack[this.stack.length - 1];
      if (frame.t === "form") {
        const form = this.formAt(root, frame.path);
        if (form) return { pages: this.formPages(form, frame), frame, numberEntry: this.zeroIsValue(root, frame) };
      } else {
        const screen = this.screenAt(root, frame.path);
        if (screen) {
          // A finished screen whose only choice is a form goes straight to the first question.
          const choices = screen.blocks.filter((b) => b.k !== "text");
          if (!this.streaming && choices.length === 1 && choices[0].k === "form" && choices[0].form.buttons.length) {
            this.stack.push({ t: "form", path: [...frame.path, screen.blocks.indexOf(choices[0])], step: 0, page: 0, sub: 0, auto: true });
            continue;
          }
          return { pages: this.screenPages(screen), frame, numberEntry: false };
        }
      }
      // The response changed shape under the caller (it is still streaming). Climb out.
      if (this.stack.length === 1) { frame.path = []; frame.page = 0; (frame as any).t = "screen"; }
      else this.stack.pop();
    }
  }

  private async draw(started: number): Promise<string> {
    // While the model writes, hold the reply until there is a full screen to show,
    // but never longer than the gateway will wait.
    while (this.streaming) {
      const { pages, frame } = this.pagesNow();
      if (pages.length > frame.page + 1) break;
      if (Date.now() - started > this.waitMs) break;
      await sleep(60);
    }
    const { pages, frame, numberEntry } = this.pagesNow();
    frame.page = Math.min(frame.page, pages.length - 1);
    const page = pages[frame.page];
    const last = frame.page >= pages.length - 1;
    const canBack = !numberEntry && (frame.page > 0 || this.stack.length > 1 || !this.atHome);

    let body = page.body;
    if (!body && this.streaming) body = this.tools.some((t) => t.status === "running") ? "Still looking it up. Press 9 for your answer." : "Still writing. Press 9 for your answer.";
    if (this.failed && !this.src) body = `Could not get an answer (${toGsm7(this.failed)}).`;
    if (!body && !this.streaming) body = "Nothing to show.";
    if (this.streaming && last && page.body) body += "\n...";
    const foot = footer(canBack, !last || this.streaming);
    let out = foot ? `${body}\n${foot}` : body;
    if (this.notice) {
      const withNotice = `${toGsm7(this.notice)}\n${out}`;
      if (gsmLength(withNotice) <= this.limit) out = withNotice;
    }
    return out;
  }
}

function stripFence(s: string): string {
  // Some models wrap the program in a code fence despite the instructions.
  return s.replace(/^\s*```[a-z-]*\n/i, "").replace(/\n```\s*$/, "");
}

function simplifyFormState(state: any): Record<string, unknown> | undefined {
  if (!state || typeof state !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [form, fields] of Object.entries(state)) {
    if (!fields || typeof fields !== "object") continue;
    const flat: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(fields as Record<string, any>)) flat[name] = v && typeof v === "object" && "value" in v ? v.value : v;
    if (Object.keys(flat).length) out[form] = flat;
  }
  return Object.keys(out).length ? out : undefined;
}
