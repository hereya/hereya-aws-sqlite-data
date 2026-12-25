import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { ChildMemory, startChildMemory } from "../../src/child-memory.ts";
import type { MemoryReader, ProcessMemory } from "../../src/child-memory/proc.ts";
import { loadConfig } from "../../src/config.ts";

const MB = 1024 * 1024;
const fakeChild = (pid?: number) => Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Children whose memory the test sets, on a clock it moves. */
function fixture(t: TestContext, reader: Partial<MemoryReader> = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const sizes = new Map<number, ProcessMemory>();
  const lines: Array<Record<string, unknown>> = [];
  const memory = new ChildMemory({
    // Read late, as a file is: whatever happens in the same tick is in it.
    reader: { process: async (pid) => (await null, sizes.get(pid) ?? null), availableBytes: () => 700 * MB, ...reader },
    logBytes: 200 * MB,
    log: (line) => lines.push(line),
  });
  /** What it holds now; its peak follows, as the kernel's does, or is pushed higher. */
  const hold = (pid: number, mb: number, spikeMb = mb) => {
    const highWaterBytes = Math.max(spikeMb * MB, sizes.get(pid)?.highWaterBytes ?? 0);
    sizes.set(pid, { residentBytes: mb * MB, highWaterBytes });
  };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await flush();
  };
  const spawn = (pid: number, mb: number) => {
    const child = fakeChild(pid);
    memory.spawned(child);
    hold(pid, mb);
    return child;
  };
  /** A statement under 100 ms, during which `change` happens. */
  const short = async (child: ChildProcess, change: () => void = () => {}) => {
    const end = memory.watch("org/app", child);
    change();
    await tick(20);
    end();
    await flush();
  };
  return { memory, sizes, lines, hold, tick, spawn, short };
}

test("a spike inside a short statement is seen, though no sample was taken", async (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  f.spawn(2, 80);
  await f.short(child);
  await f.short(child, () => f.hold(1, 60, 320));
  assert.deepEqual(f.lines, [
    { event: "request-peak", appKey: "org/app", peakMb: 320, basis: "kernel", growthMb: 270, ms: 20, children: 2, childrenMb: 140 },
  ]);
});

test("light statements on a child that stayed big: no line, however long they run", async (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  await f.short(child);
  await f.short(child, () => f.hold(1, 400));
  assert.equal(f.lines.length, 1);
  await f.short(child);
  await f.short(child, () => f.hold(1, 405)); // the peak rises, by next to nothing
  const long = f.memory.watch("org/app", child);
  await f.tick(100);
  await f.tick(900);
  long();
  await flush();
  assert.equal(f.lines.length, 1);
});

test("the peak did not rise but the memory did: the largest sample, said to be one", async (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  await f.short(child, () => f.hold(1, 60, 190)); // under the threshold, and a first read: no growth known
  assert.equal(f.lines.length, 0);
  const end = f.memory.watch("org/app", child);
  f.hold(1, 150);
  await f.tick(100);
  f.hold(1, 70);
  await f.tick(100);
  end();
  await flush();
  assert.deepEqual(f.lines, [
    { event: "request-peak", appKey: "org/app", peakMb: 150, basis: "sampled", growthMb: 90, ms: 200, children: 1, childrenMb: 150 },
  ]);
});

test("the next statement began before the read came back: the rise is said to be shared, once", async (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  await f.short(child);
  const first = f.memory.watch("org/app", child);
  first();
  const second = f.memory.watch("org/app", child); // same tick: which of the two did it?
  f.hold(1, 60, 320);
  await f.tick(20);
  second();
  await flush();
  assert.deepEqual(f.lines.map((l) => [l.peakMb, l.basis]), [[320, "shared"]]);
  await f.short(child, () => f.hold(1, 60, 500));
  assert.deepEqual([f.lines[1]?.peakMb, f.lines[1]?.basis], [500, "kernel"], "alone again, and still not credited");
});

test("back to back, but the read between them came back unchanged: the second did it, alone", async (t) => {
  const answers: Array<(m: ProcessMemory) => void> = [];
  const f = fixture(t, { process: () => new Promise((resolve) => answers.push(resolve)) });
  const at = (mb: number) => ({ residentBytes: 50 * MB, highWaterBytes: mb * MB });
  const child = f.spawn(1, 50);
  f.memory.watch("org/app", child)();
  const second = f.memory.watch("org/app", child);
  answers[0]!(at(50));
  await flush();
  second();
  answers[1]!(at(320));
  await flush();
  answers[2]!(at(320)); // the neighbours, for the line
  await flush();
  assert.deepEqual(f.lines.map((l) => [l.peakMb, l.basis]), [[320, "kernel"]]);
});

test("a read that failed leaves its rise to the next one, as shared", async (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  await f.short(child);
  const known = f.sizes.get(1)!;
  await f.short(child, () => f.sizes.delete(1));
  f.sizes.set(1, known);
  await f.short(child, () => f.hold(1, 60, 300));
  assert.deepEqual(f.lines.map((l) => [l.peakMb, l.basis]), [[300, "shared"]]);
});

test("sampling stops with the statement", async (t) => {
  let reads = 0;
  const f = fixture(t, { process: async () => (reads++, null) });
  const end = f.memory.watch("org/app", f.spawn(1, 50));
  await f.tick(100);
  await f.tick(100);
  end();
  await f.tick(5000);
  assert.equal(reads, 3);
});

test("once a minute: count, total, largest, highest peak, available; silent without a child", async (t) => {
  const f = fixture(t);
  f.memory.start();
  await f.tick(60_000);
  assert.equal(f.lines.length, 0);
  const child = f.spawn(1, 50);
  f.hold(1, 50, 410);
  f.spawn(2, 90);
  await f.tick(60_000);
  const summary = { event: "summary", children: 2, totalMb: 140, largestMb: 90, largestPeakMb: 410, availableMb: 700 };
  assert.deepEqual(f.lines.slice(), [summary]);
  child.emit("exit", 0, null);
  await f.tick(60_000);
  assert.equal(f.lines[1]?.children, 1);
  f.memory.stop();
  await f.tick(120_000);
  assert.equal(f.lines.length, 2);
});

test("a reader that throws, a process that is gone, a child that never started: nothing said, nothing thrown", async (t) => {
  const boom = () => {
    throw new Error("EACCES");
  };
  const f = fixture(t, { process: boom, availableBytes: boom });
  f.memory.start();
  const end = f.memory.watch("org/app", f.spawn(1, 900));
  await f.tick(60_000);
  end();
  const none = fakeChild();
  f.memory.spawned(none);
  f.memory.watch("org/app", none)();
  await flush();
  assert.deepEqual(f.lines, []);
});

test("off Linux nothing is measured", () => {
  assert.equal(startChildMemory(200, null), null);
});

test("the threshold: 200 MB unless CHILD_MEMORY_LOG_MB says otherwise", () => {
  assert.equal(loadConfig({}).childMemoryLogMb, 200);
  assert.equal(loadConfig({ CHILD_MEMORY_LOG_MB: "350" }).childMemoryLogMb, 350);
});
