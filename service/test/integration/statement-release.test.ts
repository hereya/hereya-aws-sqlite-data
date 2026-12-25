import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withStatement } from "../../src/statement.ts";
import { AppWorker, resolveWorkerPath, type ExecRequest } from "../../src/worker-host.ts";

// Generated columns that read one another: SQLite writes each one out again
// wherever it is named. The table below takes a few hundred bytes to describe,
// and more than a megabyte each time a statement reads its last column.

const T = 30_000;
const req = (sql: string): ExecRequest => ({ sql, binds: {}, useTx: false, mode: "single", includeMetadata: false, maxResponseBytes: 1_048_576 });
const LEVELS = 13;
const TABLE = `CREATE TABLE t (c0 REAL, ${Array.from({ length: LEVELS }, (_, i) => `c${i + 1} REAL GENERATED ALWAYS AS (c${i} + c${i} * 0.5) VIRTUAL`).join(", ")})`;

const rssMb = (worker: AppWorker): number => {
  const pid = (worker as unknown as { child: { pid: number } }).child.pid;
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" })) / 1024;
};

// The allocator keeps freed pages for a while: what tells a leak is that memory
// still grows once it has had the time to settle.
test("heavy statements one after the other: the memory of the child settles", async (t) => {
  const worker = new AppWorker("org/app", join(mkdtempSync(join(tmpdir(), "release-")), "app.db"), resolveWorkerPath(), { onTxInvalidated: () => {} });
  try {
    await worker.exec(req(TABLE), T);
    await worker.exec(req("INSERT INTO t (c0) VALUES (1)"), T);
    const read = () => worker.exec(req(`SELECT c${LEVELS} FROM t`), T);
    for (let i = 0; i < 200; i++) await read();
    const few = rssMb(worker);
    for (let i = 0; i < 200; i++) await read();
    const many = rssMb(worker);
    t.diagnostic(`${few.toFixed(0)} MB, then ${many.toFixed(0)} MB`);
    assert.ok(many - few < 80, `${few.toFixed(0)} MB after 200 reads, ${many.toFixed(0)} MB after 400`);
  } finally {
    await worker.close();
  }
});

test("released after an answer and after an error; what it answered stays", () => {
  const db = new DatabaseSync(":memory:");
  const seen: Array<{ get(): unknown }> = [];
  assert.deepEqual({ ...(withStatement(db, "SELECT 1 AS n", (s) => (seen.push(s), s.get())) as object) }, { n: 1 });
  assert.throws(() => withStatement(db, "SELECT 1", (s) => { seen.push(s); throw new Error("mine"); }), /mine/);
  for (const s of seen) assert.throws(() => s.get(), /finalized/);
});
