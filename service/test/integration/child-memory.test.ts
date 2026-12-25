import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChildMemory, type MemoryReader } from "../../src/child-memory.ts";
import { AppWorker, resolveWorkerPath, type ExecRequest } from "../../src/worker-host.ts";

// The real executor, with a memory the test makes up: what is measured must
// never change what is answered.

const MB = 1024 * 1024;
const req = (sql: string): ExecRequest => ({ sql, binds: {}, useTx: false, mode: "single", includeMetadata: false, maxResponseBytes: 1_048_576 });
const counting = (n: number) => `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT MAX(x) AS secret_name FROM c`;
const SLOW = counting(3_000_000);
const ENDLESS = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT MAX(x) FROM c";

function fixture(reader: MemoryReader, log?: (line: Record<string, unknown>) => void) {
  const lines: Array<Record<string, unknown>> = [];
  const memory = new ChildMemory({ reader, logBytes: 200 * MB, sampleMs: 10, log: log ?? ((line) => lines.push(line)) });
  const dbPath = join(mkdtempSync(join(tmpdir(), "child-memory-")), "app.db");
  const worker = new AppWorker("org/app", dbPath, resolveWorkerPath(), { onTxInvalidated: () => {}, memory });
  return { worker, lines };
}

test("a heavy statement leaves one line, without its SQL; the next, light one leaves none", async () => {
  let mb = 300;
  const pids = new Set<number>();
  const f = fixture({ residentBytes: (pid) => (pids.add(pid), mb * MB), availableBytes: () => null });
  try {
    assert.equal((await f.worker.exec(req(SLOW), 30_000)).records?.length, 1);
    assert.equal(f.lines.length, 1);
    const { ms, ...line } = f.lines[0]!;
    assert.deepEqual(line, { event: "request-peak", appKey: "org/app", peakMb: 300, children: 1, childrenMb: 300 });
    assert.ok(Number(ms) > 0);
    assert.equal(pids.has(process.pid), false, "the parent was measured instead of its child");
    mb = 60;
    await f.worker.exec(req(SLOW), 30_000);
    assert.equal(f.lines.length, 1);
  } finally {
    await f.worker.close();
  }
});

test("a statement killed at its deadline is measured too, and the fresh child after it", async () => {
  const pids = new Set<number>();
  const f = fixture({ residentBytes: (pid) => (pids.add(pid), 300 * MB), availableBytes: () => null });
  try {
    await assert.rejects(f.worker.exec(req(ENDLESS), 800), { code: "QUERY_TIMEOUT" });
    assert.equal(f.lines.length, 1);
    await f.worker.exec(req(SLOW), 30_000);
    assert.equal(f.lines.length, 2);
    assert.equal(pids.size, 2);
  } finally {
    await f.worker.close();
  }
});

test("a reader and a log that throw: the answers and the errors are the same", async () => {
  const boom = () => {
    throw new Error("no /proc");
  };
  for (const f of [fixture({ residentBytes: boom, availableBytes: boom }), fixture({ residentBytes: () => 300 * MB, availableBytes: boom }, boom)]) {
    try {
      assert.equal((await f.worker.exec(req(SLOW), 30_000)).records?.length, 1);
      await assert.rejects(f.worker.exec(req("SELECT * FROM missing"), 30_000), { code: "SQL_ERROR" });
    } finally {
      await f.worker.close();
    }
  }
});
