import type { ChildMemory } from "../child-memory.ts";
import type { SqliteBindable } from "../marshalling.ts";

export interface ExecRequest {
  sql: string;
  binds: Record<string, SqliteBindable>;
  useTx: boolean;
  mode: "single" | "script";
  includeMetadata: boolean;
  maxResponseBytes: number;
  /** Org-quota room in bytes (see quota/ceiling.ts); undefined = keep the current ceiling. */
  growBytes?: number | null;
}

export interface AppWorkerCallbacks {
  /** Fired when the executor died (timeout/crash) and any open tx is gone. */
  onTxInvalidated: (appKey: string) => void;
  /** The app's watched tables, read as each job leaves; and what a job changed (changes/). */
  watchFor?: (appKey: string) => readonly string[] | undefined;
  onChanged?: (appKey: string, tables: string[]) => void;
  /** Measures the children (child-memory.ts); absent = nothing is sampled. */
  memory?: ChildMemory | null;
}
