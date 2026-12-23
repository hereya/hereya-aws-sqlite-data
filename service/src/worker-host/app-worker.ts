import { fork, type ChildProcess } from "node:child_process";
import { BUSY_MESSAGE, BUSY_TIMEOUT_MS } from "../busy-timeout.ts";
import { ServiceError, type ErrorCode } from "../errors.ts";
import type { SqliteBindable, StatementResult } from "../marshalling.ts";
import { TxHold } from "./tx-hold.ts";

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

interface Job {
  msg: Record<string, unknown>;
  timeoutMs: number;
  resolve: (result: StatementResult | undefined) => void;
  reject: (err: ServiceError) => void;
}

export interface AppWorkerCallbacks {
  /** Fired when the executor died (timeout/crash) and any open tx is gone. */
  onTxInvalidated: (appKey: string) => void;
  /** The app's watched tables, read as each job leaves; and what a job changed (changes/). */
  watchFor?: (appKey: string) => readonly string[] | undefined;
  onChanged?: (appKey: string, tables: string[]) => void;
}
const CLOSE_GRACE_MS = 1000;

/**
 * One child process per app db, strictly serialized execution with a bounded
 * host-side queue (bounded by the Limiter upstream). The per-request deadline
 * is enforced with SIGKILL — the only mechanism guaranteed to stop a runaway
 * query stuck inside a single native sqlite3_step (worker_threads terminate()
 * cannot; verified). Only this app's in-flight work is lost; queued jobs run
 * on a fresh child.
 *
 * The queue is FIFO with ONE exception (tx-hold.ts): while the child holds an
 * explicit transaction open, autocommit writes stay queued and what can run
 * without the write lock overtakes them.
 */
export class AppWorker {
  readonly appKey: string;
  readonly dbPath: string;
  private readonly workerPath: string;
  private readonly callbacks: AppWorkerCallbacks;
  private child: ChildProcess | null = null;
  private readonly queue: Job[] = [];
  private inflight: Job | null = null;
  private timer: NodeJS.Timeout | null = null;
  private nextId = 1;
  private closed = false;
  private readonly txHold: TxHold<Job>;

  constructor(appKey: string, dbPath: string, workerPath: string, callbacks: AppWorkerCallbacks) {
    this.appKey = appKey;
    this.dbPath = dbPath;
    this.workerPath = workerPath;
    this.callbacks = callbacks;
    this.txHold = new TxHold<Job>(appKey, (job) => this.onHoldTimeout(job));
  }

  exec(req: ExecRequest, timeoutMs: number): Promise<StatementResult> {
    return this.post({ action: "exec", ...req }, timeoutMs) as Promise<StatementResult>;
  }

  async control(action: "begin" | "commit" | "rollback" | "checkpoint", timeoutMs: number): Promise<void> {
    await this.post({ action }, timeoutMs);
  }

  get busy(): boolean {
    return this.inflight !== null || this.queue.length > 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new ServiceError("UNAVAILABLE", "app is shutting down"));
    const child = this.child;
    if (!child) return;
    this.child = null;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => {
        child.kill("SIGKILL");
      }, CLOSE_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(force);
        resolve();
      });
      // Graceful path: the child closes its connections and exits itself.
      try {
        child.send({ id: 0, action: "close" });
      } catch {
        child.kill("SIGKILL");
      }
    });
  }

  private post(msg: Record<string, unknown>, timeoutMs: number): Promise<StatementResult | undefined> {
    if (this.closed) {
      return Promise.reject(new ServiceError("UNAVAILABLE", "app is shutting down"));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ msg, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  private ensureChild(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(this.workerPath, [this.dbPath], {
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.unref();
    child.channel?.unref();
    // Every handler ignores events from a child that is no longer current:
    // a deadline-killed child's late 'exit' (or a reply racing the SIGKILL)
    // must never touch the fresh child's state.
    child.on("message", (reply: { id: number; ok: boolean; tx?: boolean; result?: StatementResult; code?: ErrorCode; message?: string; sqliteCode?: number; changed?: string[] }) => {
      if (this.child !== child) return;
      const job = this.inflight;
      if (!job || reply.id === 0) return;
      this.clearTimer();
      this.inflight = null;
      this.txHold.set(reply.tx === true);
      if (reply.changed) this.callbacks.onChanged?.(this.appKey, reply.changed);
      if (reply.ok) job.resolve(reply.result);
      else job.reject(new ServiceError(reply.code ?? "SQL_ERROR", reply.message ?? "sql error", reply.sqliteCode));
      this.pump();
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.onChildDeath(new ServiceError("INTERNAL", `sql executor failed: ${err.message}`));
    });
    child.on("exit", () => {
      if (this.child !== child) return;
      this.onChildDeath(new ServiceError("INTERNAL", "sql executor exited unexpectedly"));
    });
    this.child = child;
    return child;
  }

  private pump(): void {
    if (this.inflight || this.queue.length === 0 || this.closed) return;
    const at = this.queue.findIndex((queued) => !this.txHold.holds(queued));
    if (at === -1) return; // only writes held behind an open transaction
    const job = this.queue.splice(at, 1)[0]!;
    this.inflight = job;
    const id = this.nextId++;
    job.msg.id = id;
    const watch = this.callbacks.watchFor?.(this.appKey);
    if (watch) job.msg.watch = watch;
    try {
      this.ensureChild().send(job.msg);
    } catch (err) {
      this.inflight = null;
      job.reject(new ServiceError("INTERNAL", `failed to dispatch to sql executor: ${(err as Error).message}`));
      return;
    }
    this.timer = setTimeout(() => this.onDeadline(job), job.timeoutMs);
  }

  private onDeadline(job: Job): void {
    if (this.inflight !== job) return;
    this.inflight = null;
    this.clearTimer();
    const child = this.child;
    this.child = null;
    child?.kill("SIGKILL");
    this.txHold.set(false, "worker-gone");
    this.callbacks.onTxInvalidated(this.appKey);
    job.reject(
      new ServiceError("QUERY_TIMEOUT", `query exceeded the ${job.timeoutMs}ms time limit and was aborted`),
    );
    this.pump();
  }

  private onChildDeath(err: ServiceError): void {
    this.clearTimer();
    this.child = null;
    this.txHold.set(false, "worker-gone");
    this.callbacks.onTxInvalidated(this.appKey);
    const job = this.inflight;
    this.inflight = null;
    if (job) job.reject(err);
    this.pump();
  }

  /** A held write gave up, and never runs. It is answered what the same write
   *  was answered when it did its waiting inside the worker: the lock error
   *  after the busy timeout — or its own deadline, if that one is shorter. */
  private onHoldTimeout(job: Job): void {
    const at = this.queue.indexOf(job);
    if (at === -1) return;
    this.queue.splice(at, 1);
    if (job.timeoutMs >= BUSY_TIMEOUT_MS) return job.reject(new ServiceError("SQL_ERROR", BUSY_MESSAGE));
    job.reject(new ServiceError("QUERY_TIMEOUT", `query exceeded the ${job.timeoutMs}ms time limit and was aborted`));
  }

  private failAll(err: ServiceError): void {
    this.clearTimer();
    this.txHold.set(false, "closed");
    const job = this.inflight;
    this.inflight = null;
    if (job) job.reject(err);
    while (this.queue.length > 0) this.queue.shift()!.reject(err);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
