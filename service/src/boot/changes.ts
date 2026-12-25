// Wiring of the change notices (changes/) — kept out of service.ts (220-line cap).
import { ChangeNotices, type ChangeNoticesOptions } from "../changes/notices.ts";
import { createQueueSender } from "../changes/queue.ts";
import type { ChildMemory } from "../child-memory.ts";
import type { Config } from "../config.ts";
import type { Registry } from "../registry.ts";
import type { AppSync } from "../sync.ts";
import type { TxRegistry } from "../tx.ts";
import { resolveWorkerPath, WorkerPool } from "../worker-host.ts";

/** Null = no queue is wired: no list ever reaches a worker, nothing is detected. */
export function createChangeNotices(cfg: Config, registry: Registry, overrides?: Partial<ChangeNoticesOptions>): ChangeNotices | null {
  const watch = registry.watch;
  if (cfg.changeQueueUrl === "" || !watch) return null;
  return new ChangeNotices({
    send: createQueueSender({ queueUrl: cfg.changeQueueUrl, region: cfg.awsRegion }),
    tablesOf: (appKey) => watch.tablesOf(appKey),
    ...overrides,
  });
}

/** The executors, telling the notices what they changed — and when one was killed. */
export function createWorkerPool(cfg: Config, txRegistry: TxRegistry, registry: Registry, notices: ChangeNotices | null, memory: ChildMemory | null = null): WorkerPool {
  return new WorkerPool({
    maxLiveWorkers: cfg.maxLiveWorkers,
    waitForRoomMs: cfg.workerWaitMs,
    workerPath: resolveWorkerPath(),
    callbacks: {
      memory,
      onTxInvalidated: (appKey) => {
        txRegistry.deleteByAppKey(appKey);
        // It may have committed and died before saying so.
        notices?.reread(appKey, "worker-gone");
      },
      ...(notices && {
        watchFor: (appKey: string) => registry.watch?.tablesOf(appKey),
        onChanged: (appKey: string, tables: string[]) => notices.changed(appKey, tables),
      }),
    },
    canEvict: (appKey) => !txRegistry.hasOpenTx(appKey),
  });
}

/**
 * The catch-ups, once this instance serves: whatever the previous process still
 * held in memory is lost, so every watched app it serves is re-read once; then
 * each app that joins later (from another cell), and all of them again when the
 * switch comes back on.
 */
export function startCatchUps(notices: ChangeNotices | null, registry: Registry, sync: AppSync): void {
  if (!notices) return;
  const rereadAll = (reason: "started" | "switched-on"): void => {
    for (const { orgId, appId } of sync.servedApps) notices.reread(`${orgId}/${appId}`, reason);
  };
  sync.onJoined((appKey) => notices.reread(appKey, "arrived"));
  if (registry.watch) registry.watch.onResumed = () => rereadAll("switched-on");
  rereadAll("started");
}
