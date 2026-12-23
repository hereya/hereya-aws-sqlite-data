// "In this app, these tables moved" — grouped, then queued for the automations
// engine, which re-reads the app and compares. A notice names an organization,
// an app and tables: never a value, never a row.
//
// A customer's write NEVER waits for any of this: `changed` is a Map entry, the
// queue is only ever talked to from a timer, and a queue that is down leaves
// the entry in memory until it answers.
//
// One entry per app, whatever the number of writes: it leaves QUIET_MS after the
// last one, MAX_WAIT_MS after the first at most. Order and duplicates do not
// matter (the engine re-reads), so a batch that may have been half accepted is
// simply sent again.
//
// What memory can lose always leaves a fact this machine sees, and that fact
// asks for the whole app to be re-read (`reread`): its worker was killed, this
// process started, the app arrived from another cell, the switch came back on.

export const QUIET_MS = 5_000;
export const MAX_WAIT_MS = 30_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** SQS takes at most ten messages per call. */
export const BATCH = 10;
/** Past this, "re-read the app" says as much and keeps a message small. */
const MAX_NAMES = 100;

/** The message body. `tables` absent = re-read everything this app watches. */
export interface Notice {
  v: 1;
  type: "tables-changed";
  orgId: string;
  appId: string;
  tables?: string[];
}

export type RereadReason = "worker-gone" | "started" | "arrived" | "switched-on";

/** Queues a batch; answers the indexes it could NOT queue, or throws. */
export type SendBatch = (bodies: string[]) => Promise<number[]>;

interface Entry {
  tables: Set<string>;
  all: boolean;
  firstAt: number;
  lastAt: number;
}

export interface ChangeNoticesOptions {
  send: SendBatch;
  /** The app's watched tables, undefined = none: an unwatched app never gets an entry. */
  tablesOf: (appKey: string) => readonly string[] | undefined;
  quietMs?: number;
  maxWaitMs?: number;
  now?: () => number;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ type: "changes", ts: new Date().toISOString(), ...event }));
}

export class ChangeNotices {
  private readonly opts: ChangeNoticesOptions;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private waiting = new Map<string, Entry>();
  private sending = new Map<string, Entry>();
  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  private retryAt = 0;
  private stopped = false;

  constructor(opts: ChangeNoticesOptions) {
    this.opts = opts;
    this.quietMs = opts.quietMs ?? QUIET_MS;
    this.maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
    this.now = opts.now ?? Date.now;
  }

  /** These tables of the app changed, and it is committed. */
  changed(appKey: string, tables: readonly string[]): void {
    const entry = this.entry(appKey);
    for (const name of tables) entry.tables.add(name);
    this.arm();
  }

  /** Something may have been missed: ask for the whole app. Nothing if it watches nothing. */
  reread(appKey: string, reason: RereadReason): void {
    if (this.opts.tablesOf(appKey) === undefined) return;
    this.entry(appKey).all = true;
    log({ event: "reread", appKey, reason });
    this.arm();
  }

  /** How long the oldest notice has been waiting; null = none. What the alarm watches. */
  ageSeconds(): number | null {
    let oldest: number | null = null;
    for (const map of [this.waiting, this.sending]) {
      for (const { firstAt } of map.values()) oldest = Math.min(oldest ?? firstAt, firstAt);
    }
    return oldest === null ? null : Math.max(0, Math.round((this.now() - oldest) / 1000));
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private entry(appKey: string): Entry {
    const at = this.now();
    let entry = this.waiting.get(appKey);
    if (!entry) this.waiting.set(appKey, (entry = { tables: new Set(), all: false, firstAt: at, lastAt: at }));
    entry.lastAt = at;
    return entry;
  }

  private dueAt(entry: Entry): number {
    return Math.max(this.retryAt, Math.min(entry.lastAt + this.quietMs, entry.firstAt + this.maxWaitMs));
  }

  /** One timer for everything. A write that only pushes a due date back leaves it alone. */
  private arm(): void {
    if (this.timer || this.stopped || this.sending.size > 0 || this.waiting.size === 0) return;
    let next = Infinity;
    for (const entry of this.waiting.values()) next = Math.min(next, this.dueAt(entry));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(0, next - this.now()));
    this.timer.unref();
  }

  /** Sends what is due, a batch at a time; what fails goes back with its age. Never throws. */
  private async flush(): Promise<void> {
    const at = this.now();
    for (const [appKey, entry] of this.waiting) {
      if (this.sending.size >= BATCH) break;
      if (this.dueAt(entry) > at) continue;
      this.waiting.delete(appKey);
      this.sending.set(appKey, entry);
    }
    if (this.sending.size > 0) {
      const batch = [...this.sending];
      let failed: number[];
      let error = "refused by the queue";
      try {
        failed = await this.opts.send(batch.map(([appKey, entry]) => body(appKey, entry)));
      } catch (err) {
        failed = batch.map((_, i) => i);
        error = (err as Error).message;
      }
      this.sending = new Map();
      for (const i of failed) this.putBack(...batch[i]!);
      this.settle(batch.length, failed.length, error);
    }
    this.arm();
  }

  private settle(total: number, failed: number, error: string): void {
    if (failed < total) log({ event: "queued", notices: total - failed });
    this.failures = failed > 0 ? this.failures + 1 : 0;
    this.retryAt = failed > 0 ? this.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (this.failures - 1)) : 0;
    if (failed > 0) log({ event: "queue-failed", kept: failed, attempt: this.failures, oldestSeconds: this.ageSeconds(), message: error });
  }

  private putBack(appKey: string, entry: Entry): void {
    const newer = this.waiting.get(appKey);
    if (newer) {
      for (const name of newer.tables) entry.tables.add(name);
      entry.all ||= newer.all;
      entry.lastAt = newer.lastAt;
    }
    this.waiting.set(appKey, entry);
  }
}

function body(appKey: string, entry: Entry): string {
  const [orgId, appId] = appKey.split("/") as [string, string];
  const notice: Notice = { v: 1, type: "tables-changed", orgId, appId };
  if (!entry.all && entry.tables.size <= MAX_NAMES) notice.tables = [...entry.tables].sort();
  return JSON.stringify(notice);
}
