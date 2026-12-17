// Spending guards. The server holds paid keys, and anyone who can reach it can ask questions.

export interface LimitsConfig {
  /** Questions one caller (an IP address or a phone number) may ask per window. */
  perCaller?: number;
  windowMs?: number;
  /** Model answers per day, across all callers. */
  dailyQuestions?: number;
  /** Paid lookups per day, across all callers. */
  dailyLookups?: number;
  /** Texts sent to other people per day, across all callers. */
  dailyTexts?: number;
  /** Every text the server sends, replies included: per number per hour, and per day in all. */
  hourlyPerNumber?: number;
  dailyOutbound?: number;
  now?: () => number;
}

export const BUSY = "Busy. Try again later.";

export class Limits {
  private readonly perCaller: number;
  private readonly windowMs: number;
  private readonly dailyQuestions: number;
  private readonly dailyLookups: number;
  private readonly dailyTexts: number;
  private texts = 0;
  private readonly now: () => number;
  private recent = new Map<string, number[]>();
  private day = "";
  private questions = 0;
  private lookups = 0;
  private readonly hourlyPerNumber: number;
  private readonly dailyOutbound: number;
  private outboundToday = 0;
  private sent = new Map<string, number[]>();

  constructor(cfg: LimitsConfig = {}) {
    this.perCaller = cfg.perCaller ?? 10;
    this.windowMs = cfg.windowMs ?? 10 * 60_000;
    this.dailyQuestions = cfg.dailyQuestions ?? 300;
    this.dailyLookups = cfg.dailyLookups ?? 100;
    this.dailyTexts = cfg.dailyTexts ?? 40;
    this.now = cfg.now ?? Date.now;
    this.hourlyPerNumber = cfg.hourlyPerNumber ?? 30;
    this.dailyOutbound = cfg.dailyOutbound ?? 300;
  }

  /** Call before every text that leaves the server. False means it must not be sent. */
  outbound(number: string): boolean {
    this.rollDay();
    if (this.outboundToday >= this.dailyOutbound) return false;
    const since = this.now() - 60 * 60_000;
    const times = (this.sent.get(number) ?? []).filter((t) => t > since);
    if (times.length >= this.hourlyPerNumber) { this.sent.set(number, times); return false; }
    times.push(this.now());
    this.sent.set(number, times);
    if (this.sent.size > 10_000) this.sent.clear();
    this.outboundToday++;
    return true;
  }

  private rollDay() {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) { this.day = today; this.questions = 0; this.lookups = 0; this.texts = 0; this.outboundToday = 0; }
  }

  /** Call before each model answer. Returns a refusal to show the caller, or null to go ahead. */
  question(caller: string | null): string | null {
    this.rollDay();
    if (this.questions >= this.dailyQuestions) return BUSY;
    if (caller) {
      const since = this.now() - this.windowMs;
      const times = (this.recent.get(caller) ?? []).filter((t) => t > since);
      if (times.length >= this.perCaller) { this.recent.set(caller, times); return "Too many questions. Try again in a few minutes."; }
      times.push(this.now());
      this.recent.set(caller, times);
      if (this.recent.size > 10_000) this.recent.clear();
    }
    this.questions++;
    return null;
  }

  /** Call before each paid lookup. False means the day's budget is spent. */
  lookup(): boolean {
    this.rollDay();
    if (this.lookups >= this.dailyLookups) return false;
    this.lookups++;
    return true;
  }

  /** Call before each text sent to someone other than the caller. */
  text(): boolean {
    this.rollDay();
    if (this.texts >= this.dailyTexts) return false;
    this.texts++;
    return true;
  }
}
