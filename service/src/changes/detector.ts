// WHICH watched tables a statement changed — inside the worker, on the two
// connections every write of a database goes through (sql-worker.ts).
//
// SQLite's authorizer names, while a statement is COMPILED, every table it will
// write: triggers, cascades, WITHOUT ROWID and rebuilt tables included (the
// session extension misses keyless and rebuilt tables, and copies every row).
// It says nothing about whether a row really moved, so a table is kept only if
// `total_changes()` advanced, or if the schema version did.
//
// THREE RULES, because this sits under every customer write:
//   1. Nothing watched = nothing installed: one test per message.
//   2. An authorizer that throws, or answers anything but OK, REFUSES the
//      statement. Ours catches everything and always answers OK.
//   3. A detection that fails reports ALL the watched tables. A useless notice
//      costs a re-read; a missing one is a change nobody applies.
//
// Inside a transaction the names wait for its end: reported before the COMMIT,
// they would be re-read too early. A ROLLBACK drops them.
import { constants, type DatabaseSync, type StatementSync } from "node:sqlite";

const {
  SQLITE_OK, SQLITE_INSERT, SQLITE_UPDATE, SQLITE_DELETE, SQLITE_ALTER_TABLE,
  SQLITE_CREATE_TABLE, SQLITE_DROP_TABLE, SQLITE_CREATE_VTABLE, SQLITE_DROP_VTABLE,
} = constants;

interface ConnState {
  /** Watched tables the running statement may write rows of. */
  touched: Set<string>;
  /** Watched tables the running statement may create, drop or rename. */
  reshaped: Set<string>;
  /** Changed, waiting for the end of the open transaction. */
  pending: Set<string>;
  /** Detection failed, or the open transaction began under another list. */
  unsure: boolean;
  wasInTx: boolean;
  before: number;
  schema: number;
  changes: StatementSync;
}

function readInt(stmt: StatementSync): number {
  return Number(Object.values(stmt.get() as object)[0]);
}

export class ChangeDetector {
  /** Lower-cased name → the name as the registry spells it. Null = idle. */
  private watched: Map<string, string> | null = null;
  private key = "";
  private readonly conns = new Map<DatabaseSync, ConnState>();
  private armed: DatabaseSync | null = null;

  /** Before a statement (or BEGIN / COMMIT) runs on `db`. Never throws. */
  before(db: DatabaseSync, tables: readonly string[] | undefined): void {
    if (tables === undefined && this.watched === null) return;
    try {
      this.use(tables);
      if (this.watched === null) return;
      this.armed = db;
      const state = this.conns.get(db) ?? this.install(db);
      state.touched.clear();
      state.reshaped.clear();
      state.before = readInt(state.changes);
    } catch {
      const state = this.conns.get(db);
      if (state) state.unsure = true;
    }
  }

  /**
   * After it ran, whether it succeeded or not (a script that failed half-way
   * has committed its first half). The tables to report now. Never throws.
   */
  after(): string[] | undefined {
    const db = this.armed;
    if (db === null || this.watched === null) return undefined;
    this.armed = null;
    const state = this.conns.get(db);
    try {
      if (!state) return this.inTransaction(db) ? undefined : this.all();
      if (state.touched.size > 0 && readInt(state.changes) !== state.before) add(state.pending, state.touched);
      if (state.reshaped.size > 0 && this.schemaMoved(db, state)) add(state.pending, state.reshaped);
      if (db.isTransaction) {
        state.wasInTx = true;
        return undefined;
      }
      // A rollback puts the schema version BACK: read it again, or the next
      // ALTER would land on the number already remembered.
      if (state.wasInTx) state.schema = this.schemaVersion(db);
      state.wasInTx = false;
      const out = state.unsure ? this.all() : [...state.pending];
      state.unsure = false;
      state.pending.clear();
      return out.length > 0 ? out : undefined;
    } catch {
      if (state) state.unsure = true;
      return this.inTransaction(db) ? undefined : this.all();
    }
  }

  /** The transaction of `db` was rolled back: what waited for it never happened. */
  rolledBack(db: DatabaseSync): void {
    const state = this.conns.get(db);
    if (!state) return;
    state.pending.clear();
    state.unsure = false;
  }

  private all(): string[] {
    return [...new Set(this.watched?.values() ?? [])];
  }

  private inTransaction(db: DatabaseSync): boolean {
    try {
      return db.isTransaction;
    } catch {
      return false;
    }
  }

  private use(tables: readonly string[] | undefined): void {
    const key = tables?.join("\0") ?? "";
    if (key === this.key) return;
    this.key = key;
    if (key === "") {
      this.watched = null;
      for (const db of this.conns.keys()) db.setAuthorizer(null);
      this.conns.clear();
      return;
    }
    this.watched = new Map(tables!.map((name) => [name.toLowerCase(), name]));
    for (const [db, state] of this.conns) if (this.inTransaction(db)) state.unsure = true;
  }

  private install(db: DatabaseSync): ConnState {
    const state: ConnState = {
      touched: new Set(),
      reshaped: new Set(),
      pending: new Set(),
      // Watching starts inside a transaction: what it already wrote was not seen.
      unsure: this.inTransaction(db),
      wasInTx: this.inTransaction(db),
      before: 0,
      schema: this.schemaVersion(db),
      changes: db.prepare("SELECT total_changes()"),
    };
    this.conns.set(db, state);
    db.setAuthorizer((action, arg1, arg2, dbName) => {
      try {
        this.note(state, action, arg1, arg2, dbName);
      } catch {
        state.unsure = true;
      }
      return SQLITE_OK;
    });
    return state;
  }

  private note(state: ConnState, action: number, arg1: string | null, arg2: string | null, dbName: string | null): void {
    switch (action) {
      case SQLITE_INSERT:
      case SQLITE_UPDATE:
      case SQLITE_DELETE:
        if (dbName === "main") this.keep(state.touched, arg1);
        return;
      case SQLITE_CREATE_TABLE:
      case SQLITE_DROP_TABLE:
      case SQLITE_CREATE_VTABLE:
      case SQLITE_DROP_VTABLE:
        if (dbName === "main") this.keep(state.reshaped, arg1);
        return;
      case SQLITE_ALTER_TABLE:
        // (schema, table): the OLD name only. `new_x RENAME TO x` ends a rebuild
        // of x without naming it, so any ALTER counts for every watched table.
        if (arg1 === "main" && arg2 !== null) for (const name of this.watched?.values() ?? []) state.reshaped.add(name);
        return;
      default:
    }
  }

  private keep(into: Set<string>, table: string | null): void {
    if (table === null) return;
    const name = this.watched?.get(table.toLowerCase());
    if (name !== undefined) into.add(name);
  }

  /** `CREATE TABLE IF NOT EXISTS` on an existing table is announced too: only a new version counts. */
  private schemaMoved(db: DatabaseSync, state: ConnState): boolean {
    const version = this.schemaVersion(db);
    const moved = version !== state.schema;
    state.schema = version;
    return moved;
  }

  private schemaVersion(db: DatabaseSync): number {
    return readInt(db.prepare("PRAGMA schema_version"));
  }
}

function add(into: Set<string>, from: Set<string>): void {
  for (const name of from) into.add(name);
}
