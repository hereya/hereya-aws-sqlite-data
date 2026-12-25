// How much memory the executors take — MEASURE ONLY: nothing here kills,
// refuses or delays anything. One child process per app shares the machine with
// the others, and their memory was the one resource nobody could read back
// afterwards. These lines are what a ceiling can later be chosen from.
//
// Two kinds of journal line, both `{"type":"child-memory"}`:
//   request-peak  a statement that took its child over `logBytes`, or made it
//                 grow by `growthLogBytes` (child-memory/statement.ts)
//   summary       once a minute, while there is at least one child
// Never the SQL, nor a value: sizes, a duration and the app's key.
//
// Every statement is read once as it ends, and every 100 ms while it runs. The
// kernel's high-water mark catches what falls between two reads. What stays
// unseen: a spike below the most the child had already reached, in a statement
// too short to be sampled. The mark is never reset: that would be a write.
import type { ChildProcess } from "node:child_process";
import { procMemoryReader, type MemoryReader } from "./child-memory/proc.ts";
import { ChildState, StatementMemory } from "./child-memory/statement.ts";

const MB = 1024 * 1024;
const GROWTH_LOG_BYTES = 64 * MB;

export interface ChildMemoryOptions {
  reader: MemoryReader;
  /** A statement that takes its child over this is logged. */
  logBytes: number;
  /** So is one that makes it grow by this much, whatever it reaches. */
  growthLogBytes?: number;
  sampleMs?: number;
  summaryMs?: number;
  log?: (line: Record<string, unknown>) => void;
}

interface Totals {
  children: number;
  totalMb: number;
  largestMb: number;
  largestPeakMb: number;
}

const toMb = (bytes: number): number => Math.round(bytes / MB);

/** A probe must never be what fails a request: whatever it throws is dropped. */
async function quietly(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // nothing to do: this measure is lost, the request is not
  }
}

export class ChildMemory {
  /** Every child not yet gone, the ones being closed or killed included. */
  private readonly children = new Map<number, ChildState>();
  private readonly opts: ChildMemoryOptions;
  private readonly growthLogBytes: number;
  private readonly log: (line: Record<string, unknown>) => void;
  private summaryTimer: NodeJS.Timeout | null = null;

  constructor(opts: ChildMemoryOptions) {
    this.opts = opts;
    this.growthLogBytes = opts.growthLogBytes ?? GROWTH_LOG_BYTES;
    this.log = opts.log ?? ((line) => console.log(JSON.stringify({ type: "child-memory", ...line })));
  }

  spawned(child: ChildProcess): void {
    const pid = child.pid;
    if (pid === undefined) return; // never started: its 'error' event follows
    this.children.set(pid, new ChildState(pid));
    child.once("exit", () => this.children.delete(pid));
  }

  /** Measure `child` until the returned function is called, once its statement is over. */
  watch(appKey: string, child: ChildProcess): () => void {
    const state = child.pid === undefined ? undefined : this.children.get(child.pid);
    if (!state) return () => {};
    const startedAt = Date.now();
    const statement = new StatementMemory(state);
    let atPeak: Totals | null = null;
    let totalledAt = 0;
    const read = (): Promise<void> =>
      quietly(async () => {
        const openFrom = state.openFrom;
        const memory = await this.opts.reader.process(state.pid);
        if (memory === null) return;
        statement.observe(memory, openFrom, this.opts.logBytes);
        // The neighbours are read only for a line that will be written.
        if (!statement.isHeavy(this.growthLogBytes) || statement.peakBytes <= totalledAt) return;
        totalledAt = statement.peakBytes;
        atPeak = await this.totals();
      });
    let sampling: Promise<void> | null = null;
    const timer = setInterval(() => {
      sampling ??= read().finally(() => (sampling = null));
    }, this.opts.sampleMs ?? 100);
    timer.unref();
    return () => {
      clearInterval(timer);
      const ms = Date.now() - startedAt;
      state.running = false;
      void quietly(async () => {
        await Promise.all([sampling, read()]);
        if (!statement.isHeavy(this.growthLogBytes)) return;
        const sizes = { peakMb: toMb(statement.peakBytes), basis: statement.basis, growthMb: toMb(statement.growthBytes) };
        this.log({ event: "request-peak", appKey, ...sizes, ms, ...(atPeak && { children: atPeak.children, childrenMb: atPeak.totalMb }) });
      });
    };
  }

  start(): void {
    this.stop();
    this.summaryTimer = setInterval(() => void quietly(() => this.summarise()), this.opts.summaryMs ?? 60_000);
    this.summaryTimer.unref();
  }

  stop(): void {
    if (this.summaryTimer) clearInterval(this.summaryTimer);
    this.summaryTimer = null;
  }

  private async summarise(): Promise<void> {
    const totals = await this.totals();
    if (totals === null) return;
    const available = this.opts.reader.availableBytes();
    this.log({ event: "summary", ...totals, availableMb: available === null ? null : toMb(available) });
  }

  /** Null when no child could be read: "0 MB" would be a false measure. */
  private async totals(): Promise<Totals | null> {
    const pids = [...this.children.keys()];
    const read = (await Promise.all(pids.map((pid) => this.opts.reader.process(pid)))).filter((m) => m !== null);
    if (read.length === 0) return null;
    return {
      children: pids.length,
      totalMb: toMb(read.reduce((sum, m) => sum + m.residentBytes, 0)),
      largestMb: toMb(Math.max(...read.map((m) => m.residentBytes))),
      largestPeakMb: toMb(Math.max(...read.map((m) => m.highWaterBytes))),
    };
  }
}

/** Null where memory cannot be read (off Linux). */
export function startChildMemory(logMb: number, reader: MemoryReader | null = procMemoryReader()): ChildMemory | null {
  if (reader === null) return null;
  const memory = new ChildMemory({ reader, logBytes: logMb * MB });
  memory.start();
  return memory;
}
