// Child-process entry: owns the SQLite connections for exactly one app db.
// This is a PROCESS (not a worker thread) on purpose: a runaway query inside a
// single native sqlite3_step (e.g. an aggregate over an infinite recursive CTE)
// cannot be interrupted by V8 termination — only an OS-level SIGKILL is
// guaranteed to stop it. WAL mode makes that crash-safe (the uncommitted
// transaction rolls back on reopen).
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { BUSY_TIMEOUT_MS } from "./busy-timeout.ts";
import { ChangeDetector } from "./changes/detector.ts";
import type { ErrorCode } from "./errors.ts";
import {
  assertResponseSize,
  marshalRows,
  type ColumnMetadata,
  type SqliteBindable,
  type StatementResult,
} from "./marshalling.ts";
import { WriteCeiling } from "./quota/ceiling.ts";
import { withStatement } from "./statement.ts";
import { loadVec, resolveVec0Path } from "./vec.ts";

interface ExecMessage {
  id: number;
  action: "exec";
  sql: string;
  binds: Record<string, SqliteBindable>;
  useTx: boolean;
  mode: "single" | "script";
  includeMetadata: boolean;
  maxResponseBytes: number;
  /** Bytes this statement may grow the file by (org quota); null = no
   *  ceiling; absent = keep the ceiling already set (the rest of a batch). */
  growBytes?: number | null;
  watch?: readonly string[];
}

interface ControlMessage {
  id: number;
  action: "begin" | "commit" | "rollback" | "checkpoint" | "close";
  /** The tables an automation watches (changes/); absent = none, nothing is installed. */
  watch?: readonly string[];
}

type WorkerMessage = ExecMessage | ControlMessage;

interface WorkerReply {
  id: number;
  ok: boolean;
  /** The transaction connection is inside a transaction, i.e. it holds the
   *  write lock: the parent keeps autocommit writes back (worker-host/tx-hold.ts). */
  tx?: boolean;
  result?: StatementResult;
  code?: ErrorCode;
  message?: string;
  /** SQLite's extended result code (node:sqlite `errcode`), when there is one. */
  sqliteCode?: number;
  /** Watched tables whose committed content changed (changes/detector.ts). */
  changed?: string[];
}

const dbPath = process.argv[2];
if (!dbPath) throw new Error("usage: sql-worker <dbPath>");
if (typeof process.send !== "function") throw new Error("sql-worker must run as a forked child with IPC");

// Two connections: autocommit traffic must never land inside an open explicit
// transaction, so explicit transactions get their own connection.
let autoConn: DatabaseSync | null = null;
let txConn: DatabaseSync | null = null;

// Resolved once at startup: a missing extension kills the worker immediately
// (no silent no-vec mode) — and boot already asserted it loads (vec.ts).
const vec0Path = resolveVec0Path();

function openConn(): DatabaseSync {
  // allowExtension only enables the host-side loadExtension() API; loadVec
  // re-disables extension loading right after vec0 registers, so tenant SQL
  // never sees load_extension().
  const db = new DatabaseSync(dbPath!, { allowExtension: true });
  loadVec(db, vec0Path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("PRAGMA synchronous=NORMAL");
  // A checkpointed WAL is truncated back to this, instead of keeping the
  // high-water mark of the largest write ever made on the disk forever.
  db.exec("PRAGMA journal_size_limit=67108864");
  return db;
}

const ceiling = new WriteCeiling();
const detector = new ChangeDetector();

function conn(useTx: boolean): DatabaseSync {
  if (useTx) {
    if (!txConn) txConn = openConn();
    return txConn;
  }
  if (!autoConn) autoConn = openConn();
  return autoConn;
}

function columnMetadata(stmt: StatementSync): ColumnMetadata[] {
  return stmt.columns().map((c) => ({
    name: c.name ?? c.column ?? "",
    typeName: c.type ?? undefined,
  }));
}

function toSafeNumber(v: number | bigint): number {
  const n = typeof v === "bigint" ? Number(v) : v;
  return Number.isSafeInteger(n) ? n : 0;
}

function execSingle(msg: ExecMessage): StatementResult {
  return withStatement(conn(msg.useTx), msg.sql, (stmt) => runStatement(stmt, msg));
}

function runStatement(stmt: StatementSync, msg: ExecMessage): StatementResult {
  stmt.setReadBigInts(true);
  stmt.setAllowBareNamedParameters(true);
  const cols = columnMetadata(stmt);
  if (cols.length > 0) {
    const rows = stmt.all(msg.binds) as Array<Record<string, unknown>>;
    const result: StatementResult = {
      records: marshalRows(cols, rows),
      columnMetadata: msg.includeMetadata ? cols : undefined,
      numberOfRecordsUpdated: 0,
    };
    assertResponseSize(result, msg.maxResponseBytes);
    return result;
  }
  const info = stmt.run(msg.binds);
  return {
    numberOfRecordsUpdated: toSafeNumber(info.changes),
    lastInsertId: toSafeNumber(info.lastInsertRowid),
  };
}

function totalChanges(db: DatabaseSync): number {
  return withStatement(db, "SELECT total_changes() AS c", (stmt) => toSafeNumber((stmt.get() as { c: number | bigint }).c));
}

function execScript(msg: ExecMessage): StatementResult {
  const db = conn(msg.useTx);
  const before = totalChanges(db);
  db.exec(msg.sql);
  return { numberOfRecordsUpdated: totalChanges(db) - before };
}

function handle(msg: WorkerMessage): WorkerReply {
  switch (msg.action) {
    case "exec": {
      const db = conn(msg.useTx);
      ceiling.apply(db, msg.growBytes, msg.useTx);
      detector.before(db, msg.watch);
      try {
        const result = msg.mode === "script" ? execScript(msg) : execSingle(msg);
        return { id: msg.id, ok: true, result };
      } catch (err) {
        throw ceiling.translate(db, err);
      }
    }
    case "begin":
      ceiling.resetTx();
      detector.before(conn(true), msg.watch);
      conn(true).exec("BEGIN IMMEDIATE");
      return { id: msg.id, ok: true };
    case "commit":
      ceiling.resetTx();
      detector.before(conn(true), msg.watch);
      conn(true).exec("COMMIT");
      return { id: msg.id, ok: true };
    case "rollback":
      ceiling.resetTx();
      detector.before(conn(true), msg.watch);
      conn(true).exec("ROLLBACK");
      detector.rolledBack(conn(true));
      return { id: msg.id, ok: true };
    case "checkpoint":
      // shutdown drain: fold the WAL into the main db so litestream's final
      // sync ships a complete snapshot of the tail
      conn(false).exec("PRAGMA wal_checkpoint(TRUNCATE)");
      return { id: msg.id, ok: true };
    case "close":
      try {
        autoConn?.close();
        txConn?.close();
      } catch {
        // closing is best-effort; the process is exiting
      }
      process.send!({ id: msg.id, ok: true } satisfies WorkerReply);
      process.exit(0);
  }
}

process.on("message", (msg: WorkerMessage) => {
  try {
    const reply = handle(msg);
    process.send!({ ...reply, tx: txConn?.isTransaction === true, changed: detector.after() });
  } catch (err) {
    const isServiceShaped = typeof err === "object" && err !== null && "code" in err && "status" in err;
    const reply: WorkerReply = {
      id: msg.id,
      ok: false,
      tx: txConn?.isTransaction === true,
      code: isServiceShaped ? ((err as { code: ErrorCode }).code) : "SQL_ERROR",
      message: err instanceof Error ? err.message : String(err),
      sqliteCode: typeof (err as { errcode?: unknown })?.errcode === "number" ? (err as { errcode: number }).errcode : undefined,
      changed: detector.after(),
    };
    process.send!(reply);
  }
});

// If the parent dies (or deliberately disconnects), don't linger as an orphan.
process.on("disconnect", () => process.exit(0));
