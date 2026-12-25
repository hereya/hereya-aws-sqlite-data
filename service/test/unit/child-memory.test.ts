import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ChildMemory, procMemoryReader, readStatmBytes, startChildMemory } from "../../src/child-memory.ts";
import { loadConfig } from "../../src/config.ts";

const MB = 1024 * 1024;
const fakeChild = (pid?: number) => Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;

/** Children whose size the test sets, on a clock it moves. */
function fixture(t: TestContext, reader: Partial<{ residentBytes: () => number; availableBytes: () => number }> = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const sizes = new Map<number, number>();
  const lines: Array<Record<string, unknown>> = [];
  const reads = { count: 0 };
  const memory = new ChildMemory({
    reader: {
      residentBytes: (pid) => {
        reads.count++;
        const mb = sizes.get(pid);
        return mb === undefined ? null : mb * MB;
      },
      availableBytes: () => 700 * MB,
      ...reader,
    },
    logBytes: 200 * MB,
    log: (line) => lines.push(line),
  });
  const spawn = (pid: number, mb: number) => {
    const child = fakeChild(pid);
    sizes.set(pid, mb);
    memory.spawned(child);
    return child;
  };
  return { memory, sizes, lines, reads, spawn, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test("over the threshold: one line, with the peak and what the children held at that moment", (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 50);
  f.spawn(2, 80);
  const end = f.memory.watch("org/app", child);
  f.tick(100);
  f.sizes.set(1, 320);
  f.tick(100);
  f.sizes.set(1, 60);
  f.sizes.set(2, 10);
  f.tick(150);
  end();
  assert.deepEqual(f.lines, [{ event: "request-peak", appKey: "org/app", peakMb: 320, ms: 350, children: 2, childrenMb: 400 }]);
  f.tick(1000);
  assert.equal(f.lines.length, 1, "sampling went on after the end");
});

test("an ordinary statement: no line, and nothing read at all when it is short", (t) => {
  const f = fixture(t);
  const child = f.spawn(1, 200);
  const long = f.memory.watch("org/app", child);
  f.tick(500);
  long();
  const before = f.reads.count;
  f.sizes.set(1, 900);
  const short = f.memory.watch("org/app", child);
  f.tick(99);
  short();
  f.tick(1000);
  assert.equal(f.reads.count, before);
  assert.deepEqual(f.lines, []);
});

test("the last read, as the statement ends, counts", (t) => {
  const f = fixture(t);
  const end = f.memory.watch("org/app", f.spawn(1, 50));
  f.tick(100);
  f.sizes.set(1, 250);
  end();
  assert.equal(f.lines[0]?.peakMb, 250);
});

test("once a minute: count, total, largest, available; silent without a child", (t) => {
  const f = fixture(t);
  f.memory.start();
  f.tick(60_000);
  assert.equal(f.lines.length, 0);
  const child = f.spawn(1, 50);
  f.spawn(2, 90);
  f.tick(60_000);
  assert.deepEqual(f.lines, [{ event: "summary", children: 2, totalMb: 140, largestMb: 90, availableMb: 700 }]);
  child.emit("exit", 0, null);
  f.tick(60_000);
  assert.deepEqual(f.lines.slice(1).map((l) => l.children), [1]);
  f.memory.stop();
  f.tick(120_000);
  assert.equal(f.lines.length, 2);
});

test("a reader that throws, a process that is gone, a child that never started: nothing is said, nothing thrown", (t) => {
  const boom = () => {
    throw new Error("EACCES");
  };
  const f = fixture(t, { residentBytes: boom, availableBytes: boom });
  f.memory.start();
  const end = f.memory.watch("org/app", f.spawn(1, 900));
  f.tick(60_000);
  end();
  const none = fakeChild();
  f.memory.spawned(none);
  f.memory.watch("org/app", none)();
  assert.deepEqual(f.lines, []);
});

test("statm: the second field, in pages; null when it cannot be read", () => {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  mkdirSync(join(root, "42"));
  writeFileSync(join(root, "42", "statm"), "290000 51200 9000 12000 0 60000 0\n");
  assert.equal(readStatmBytes(42, root), 200 * MB);
  assert.equal(readStatmBytes(43, root), null);
  writeFileSync(join(root, "42", "statm"), "");
  assert.equal(readStatmBytes(42, root), null);
});

test("off Linux nothing is measured", () => {
  assert.equal(procMemoryReader("darwin"), null);
  assert.equal(startChildMemory(200, null), null);
});

test("on Linux statm agrees with the kernel's own figure for this process", { skip: process.platform !== "linux" }, () => {
  const measured = procMemoryReader()!.residentBytes(process.pid)!;
  assert.ok(Math.abs(measured - process.memoryUsage().rss) < 32 * MB, `${measured} bytes`);
});

test("the threshold: 200 MB unless CHILD_MEMORY_LOG_MB says otherwise", () => {
  assert.equal(loadConfig({}).childMemoryLogMb, 200);
  assert.equal(loadConfig({ CHILD_MEMORY_LOG_MB: "350" }).childMemoryLogMb, 350);
});
