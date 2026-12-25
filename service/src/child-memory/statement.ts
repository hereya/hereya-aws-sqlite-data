import type { ProcessMemory } from "./proc.ts";

/** What is known of one child, from one read to the next. */
export class ChildState {
  readonly pid: number;
  /** Statements started so far; the last one is number `started`. */
  started = 0;
  running = false;
  /** Last known VmHWM; null until the first read. */
  highWater: number | null = null;
  /** First statement that may have raised VmHWM since `highWater` was read. */
  unreadFrom = 1;
  /** VmRSS read between two statements; null when the next one had already begun. */
  idleResident: number | null = null;

  constructor(pid: number) {
    this.pid = pid;
  }

  /** The first statement a read issued now might NOT cover. */
  get openFrom(): number {
    return this.running ? this.started : this.started + 1;
  }
}

/**
 * How much the peak can be trusted:
 *   kernel   VmHWM rose while this statement alone was running: its true peak
 *   shared   VmHWM rose, but another statement ran before it could be read: the
 *            peak is real, and may be the other one's
 *   sampled  VmHWM did not rise: the largest VmRSS seen, so possibly too low
 */
export type PeakBasis = "kernel" | "shared" | "sampled";

/** One statement, and the memory credited to it. */
export class StatementMemory {
  private readonly child: ChildState;
  private readonly id: number;
  private baseline: number | null;
  private largestSeen = 0;
  private raisedTo: number | null = null;
  private raisedBy = 0;
  private shared = false;
  private crossed = false;

  constructor(child: ChildState) {
    this.child = child;
    this.id = ++child.started;
    child.running = true;
    this.baseline = child.idleResident;
    child.idleResident = null;
  }

  /** `openFrom` is the child's, as the read was ISSUED: what it saw came later. */
  observe(read: ProcessMemory, openFrom: number, logBytes: number): void {
    const { child } = this;
    const alone = child.started === this.id;
    if (alone) {
      this.largestSeen = Math.max(this.largestSeen, read.residentBytes);
      if (child.running) this.baseline ??= read.residentBytes;
      else if (openFrom > this.id) child.idleResident = read.residentBytes;
    }
    const before = child.highWater;
    if (before === null || read.highWaterBytes > before) {
      this.raisedTo = read.highWaterBytes;
      // A first read also counts the start of the process: not a growth.
      if (before !== null) this.raisedBy += read.highWaterBytes - before;
      if (!alone || child.unreadFrom !== this.id) this.shared = true;
      if ((before ?? 0) <= logBytes && read.highWaterBytes > logBytes) this.crossed = true;
      child.highWater = read.highWaterBytes;
    }
    child.unreadFrom = Math.max(child.unreadFrom, openFrom);
  }

  get peakBytes(): number {
    return this.raisedTo ?? this.largestSeen;
  }

  get basis(): PeakBasis {
    if (this.raisedTo === null) return "sampled";
    return this.shared ? "shared" : "kernel";
  }

  /** At least this much more than before it; 0 when that is not known. */
  get growthBytes(): number {
    return Math.max(this.raisedBy, this.baseline === null ? 0 : this.peakBytes - this.baseline);
  }

  /** It took the child over the threshold, or made it grow a lot. Running on a
   *  child that was already big is neither. */
  isHeavy(growthLogBytes: number): boolean {
    return this.crossed || this.growthBytes >= growthLogBytes;
  }
}
