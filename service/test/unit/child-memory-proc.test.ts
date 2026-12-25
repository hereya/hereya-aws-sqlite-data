import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { procMemoryReader, readProcessMemory } from "../../src/child-memory/proc.ts";

const MB = 1024 * 1024;

test("VmRSS and VmHWM, in kB; null for a zombie or a process that is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  const status = join(root, "42", "status");
  mkdirSync(join(root, "42"));
  writeFileSync(status, "Name:\tnode\nVmPeak:\t 1160000 kB\nVmSize:\t 1150000 kB\nVmHWM:\t  327680 kB\nVmRSS:\t  204800 kB\nRssAnon:\t  100000 kB\n");
  assert.deepEqual(await readProcessMemory(42, root), { residentBytes: 200 * MB, highWaterBytes: 320 * MB });
  writeFileSync(status, "Name:\tnode\nState:\tZ (zombie)\nThreads:\t1\n");
  assert.equal(await readProcessMemory(42, root), null);
  assert.equal(await readProcessMemory(43, root), null);
});

test("no reader off Linux", () => {
  assert.equal(procMemoryReader("darwin"), null);
});

test("on Linux, the kernel's figures for this very process", { skip: process.platform !== "linux" }, async () => {
  const { residentBytes, highWaterBytes } = (await procMemoryReader()!.process(process.pid))!;
  assert.ok(Math.abs(residentBytes - process.memoryUsage().rss) < 32 * MB, `${residentBytes} bytes`);
  assert.ok(highWaterBytes >= residentBytes - MB);
});
