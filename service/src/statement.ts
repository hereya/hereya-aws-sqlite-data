import type { DatabaseSync, StatementSync } from "node:sqlite";

/** Missing from the types, there since Node 24.22. */
type Releasable = StatementSync & { close(): void };

/** A statement is released as soon as it has answered. Left to the garbage
 *  collector it stays: its memory is SQLite's, V8 does not see it, and a hundred
 *  bytes of SQL can compile to tens of megabytes (generated columns that read
 *  one another). A few dozen reads would then fill the machine, while each of
 *  them is far under the time limit. */
export function withStatement<T>(db: DatabaseSync, sql: string, use: (stmt: StatementSync) => T): T {
  const stmt = db.prepare(sql) as Releasable;
  try {
    return use(stmt);
  } finally {
    stmt.close();
  }
}
