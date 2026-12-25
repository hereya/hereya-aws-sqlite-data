// How much memory the executors take — MEASURE ONLY: nothing here kills,
// refuses or delays anything. One child process per app shares the machine with
// the others, and their memory was the one resource nobody could read back
// afterwards. These lines are what a ceiling can later be chosen from.
//
// Two kinds of journal line, both `{"type":"child-memory"}`:
//   request-peak  a statement during which its child went over `logBytes`
//   summary       once a minute, while there is at least one child
// Never the SQL, nor a value: sizes, a duration and the app's key.
//
// What it cannot see: a statement shorter than one tick is not sampled (and
// costs nothing), and a spike between two ticks is missed.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { readMemoryAvailableBytes } from "./capacity.ts";

/** Null = unreadable (the process is gone, or there is no /proc). */
export interface MemoryReader {
  residentBytes: (pid: number) => number | null;
  availableBytes: () => number | null;
}

// /proc/<pid>/statm counts pages, and Node cannot ask for their size: 4 KB on
// the pinned image (AL2023 arm64).
const PAGE_BYTES = 4096;
const MB = 1024 * 1024;

/** Second field of /proc/<pid>/statm, in bytes. */
export function readStatmBytes(pid: number, procRoot = "/proc"): number | null {
  try {
    const pages = /^\d+ (\d+)/.exec(readFileSync(`${procRoot}/${pid}/statm`, "utf8"))?.[1];
    return pages === undefined ? null : Number(pages) * PAGE_BYTES;
  } catch {
    return null;
  }
}

/** Null off Linux: no /proc, so nothing is sampled and nothing is said. */
export function procMemoryReader(platform: string = process.platform): MemoryReader | null {
  if (platform !== "linux") return null;
  return { residentBytes: (pid) => readStatmBytes(pid), availableBytes: () => readMemoryAvailableBytes() };
}

export interface ChildMemoryOptions {
  reader: MemoryReader;
  /** A statement whose peak passes this is logged. */
  logBytes: number;
  sampleMs?: number;
  summaryMs?: number;
  log?: (line: Record<string, unknown>) => void;
}

interface Totals {
  children: number;
  totalMb: number;
  largestMb: number;
}

const toMb = (bytes: number): number => Math.round(bytes / MB);

/** A probe must never be what fails a request: whatever it throws is dropped. */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // nothing to do: this measure is lost, the request is not
  }
}

export class ChildMemory {
  /** Every child not yet gone, the ones being closed or killed included. */
  private readonly pids = new Set<number>();
  private readonly opts: ChildMemoryOptions;
  private readonly log: (line: Record<string, unknown>) => void;
  private summaryTimer: NodeJS.Timeout | null = null;

  constructor(opts: ChildMemoryOptions) {
    this.opts = opts;
    this.log = opts.log ?? ((line) => console.log(JSON.stringify({ type: "child-memory", ...line })));
  }

  spawned(child: ChildProcess): void {
    const pid = child.pid;
    if (pid === undefined) return; // never started: its 'error' event follows
    this.pids.add(pid);
    child.once("exit", () => this.pids.delete(pid));
  }

  /** Sample `child` until the returned function is called, once its statement is over. */
  watch(appKey: string, child: ChildProcess): () => void {
    const pid = child.pid;
    if (pid === undefined) return () => {};
    const startedAt = Date.now();
    let peak = 0;
    let sampled = false;
    let atPeak: Totals | null = null;
    const sample = (): void =>
      quietly(() => {
        sampled = true;
        const bytes = this.opts.reader.residentBytes(pid);
        if (bytes === null || bytes <= peak) return;
        peak = bytes;
        // The neighbours are read only for a line that will be written.
        if (bytes > this.opts.logBytes) atPeak = this.totals();
      });
    const timer = setInterval(sample, this.opts.sampleMs ?? 100);
    timer.unref();
    return () => {
      clearInterval(timer);
      if (!sampled) return;
      sample(); // what it holds as it ends, often the peak
      if (peak <= this.opts.logBytes) return;
      const others = atPeak && { children: atPeak.children, childrenMb: atPeak.totalMb };
      quietly(() => this.log({ event: "request-peak", appKey, peakMb: toMb(peak), ms: Date.now() - startedAt, ...others }));
    };
  }

  start(): void {
    this.stop();
    this.summaryTimer = setInterval(() => this.summarise(), this.opts.summaryMs ?? 60_000);
    this.summaryTimer.unref();
  }

  stop(): void {
    if (this.summaryTimer) clearInterval(this.summaryTimer);
    this.summaryTimer = null;
  }

  private summarise(): void {
    quietly(() => {
      const totals = this.totals();
      if (totals === null) return;
      const available = this.opts.reader.availableBytes();
      this.log({ event: "summary", ...totals, availableMb: available === null ? null : toMb(available) });
    });
  }

  /** Null when no child could be read: "0 MB" would be a false measure. */
  private totals(): Totals | null {
    const sizes = [...this.pids].map((pid) => this.opts.reader.residentBytes(pid)).filter((b) => b !== null);
    if (sizes.length === 0) return null;
    return { children: this.pids.size, totalMb: toMb(sizes.reduce((a, b) => a + b, 0)), largestMb: toMb(Math.max(...sizes)) };
  }
}

/** Null where memory cannot be read (off Linux). */
export function startChildMemory(logMb: number, reader: MemoryReader | null = procMemoryReader()): ChildMemory | null {
  if (reader === null) return null;
  const memory = new ChildMemory({ reader, logBytes: logMb * MB });
  memory.start();
  return memory;
}
