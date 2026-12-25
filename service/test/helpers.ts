import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { Config } from "../src/config.ts";
import { AppManager } from "../src/apps.ts";
import { Limiter } from "../src/limits.ts";
import { DbQuotaGuard, StaticOrgQuotaReader } from "../src/quota.ts";
import { OrgFence } from "../src/fence.ts";
import { FileRegistry, type Registry } from "../src/registry.ts";
import type { Relay } from "../src/relay.ts";
import type { Moves } from "../src/server/move-routes.ts";
import { buildServer } from "../src/server.ts";
import { TxRegistry } from "../src/tx.ts";
import { resolveWorkerPath, WorkerPool } from "../src/worker-host.ts";

export interface TestService {
  baseUrl: string;
  registryFile: string;
  dbDir: string;
  setRegistry: (entries: Array<{ org_id: string; app_id: string; status: string }>) => void;
  /** The service's own parts, for a test that drives a background loop itself. */
  parts: { cfg: Config; manager: AppManager; txRegistry: TxRegistry; limiter: Limiter };
  close: () => Promise<void>;
}

export const DEFAULT_REGISTRY = [
  { org_id: "org-a", app_id: "app-1", status: "active" },
  { org_id: "org-a", app_id: "app-2", status: "active" },
  { org_id: "org-b", app_id: "app-1", status: "active" },
  { org_id: "org-a", app_id: "app-old", status: "inactive" },
];

export interface TestServiceOptions {
  /** Per-org `maxDbMb`. Omitted entirely = no quota guard at all (the default,
   *  so every existing test keeps running against an uncapped service). */
  quotaCaps?: Record<string, number | null>;
  /** Clock for the usage-measurement cache, so a test can jump past its TTL
   *  instead of sleeping through it. */
  quotaNow?: () => number;
  /** Orgs under a migration freeze (fence.ts); the test mutates the set to
   *  freeze/unfreeze mid-run. Omitted = no fence at all. */
  frozenOrgs?: Set<string>;
  /** Placement over the file registry, and the relay towards the other cells
   *  (relay.test.ts). Omitted = one cell that holds everything. */
  wrapRegistry?: (inner: Registry) => Registry;
  relay?: Relay;
  onDeleteApp?: (orgId: string, appId: string) => Promise<void>;
  /** Database moves, built from the service's own parts (move.test.ts). */
  moves?: (parts: { cfg: Config; registry: Registry; manager: AppManager; limiter: Limiter; txRegistry: TxRegistry }) => Moves;
  ensureServed?: (orgId: string, appId: string) => Promise<void>;
}

export async function startTestService(
  overrides: Partial<Config> = {},
  opts: TestServiceOptions = {},
): Promise<TestService> {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-data-test-"));
  const registryFile = join(dir, "registry.json");
  writeFileSync(registryFile, JSON.stringify(DEFAULT_REGISTRY));

  const cfg: Config = {
    port: 0,
    dbDir: join(dir, "dbs"),
    registryMode: "file",
    registryFile,
    registryTable: "",
    cellId: "0",
    moveDrainMs: 300,
    moveMaxBytes: 64 * 1024 * 1024,
    moveKeepMs: 3_600_000,
    awsRegion: "eu-west-1",
    sqlTimeoutMs: 1500,
    txOpTimeoutMs: 3000,
    maxInflightPerApp: 16,
    maxInflightTotal: 64,
    maxLiveWorkers: 8,
    childMemoryLogMb: 200,
    txIdleMs: 15_000,
    txMaxMs: 60_000,
    maxResponseBytes: 1_048_576,
    maxRequestBytes: 1_048_576,
    maxSqlBytes: 262_144,
    registryCacheMs: 100,
    registryPollSeconds: 30,
    orgQuotaCacheMs: 0,
    orgFenceCacheMs: 0,
    litestreamDisabled: true,
    litestreamBin: "litestream",
    litestreamConfigPath: join(dir, "litestream.yml"),
    litestreamSocketPath: "",
    replicaBaseUrl: "",
    litestreamSyncIntervalMs: 200,
    litestreamRetention: "72h",
    litestreamSnapshotInterval: "6h",
    litestreamL0Retention: "5m",
    litestreamL0RetentionCheckInterval: "15s",
    litestreamLevelIntervals: ["30s", "5m", "1h"],
    bootRestoreConcurrency: 8,
    writeStatsFlushMs: 0,
    evictionIdleDays: 0,
    evictionSweepMs: 0,
    handoverEnabled: false,
    handoverTimeoutMs: 120_000,
    handoverWatchMs: 2_000,
    handoverAckMs: 10_000,
    handoverOverlapTimeoutMs: 300_000,
    heartbeatEnabled: false,
    heartbeatPeriodSeconds: 60,
    heartbeatDimension: "test",
    refusalLogGroup: "",
    refusalFlushMs: 60_000,
    changeQueueUrl: "",
    imdsEnabled: false,
    drainMs: 100,
    cloudMapServiceId: "",
    capabilitySecret: "",
    capabilityEnforce: false,
    ...overrides,
  };

  const fileRegistry = new FileRegistry(cfg.registryFile);
  const registry = opts.wrapRegistry ? opts.wrapRegistry(fileRegistry) : fileRegistry;
  const txRegistry = new TxRegistry({ idleMs: cfg.txIdleMs, maxMs: cfg.txMaxMs });
  const pool = new WorkerPool({
    maxLiveWorkers: cfg.maxLiveWorkers,
    waitForRoomMs: cfg.workerWaitMs,
    workerPath: resolveWorkerPath(),
    callbacks: { onTxInvalidated: (appKey) => txRegistry.deleteByAppKey(appKey) },
    canEvict: (appKey) => !txRegistry.hasOpenTx(appKey),
  });
  const manager = new AppManager(cfg, pool);
  const limiter = new Limiter({ maxPerApp: cfg.maxInflightPerApp, maxTotal: cfg.maxInflightTotal });
  const quota =
    opts.quotaCaps === undefined
      ? undefined
      : new DbQuotaGuard({
          dbDir: cfg.dbDir,
          reader: new StaticOrgQuotaReader(opts.quotaCaps),
          now: opts.quotaNow,
        });
  const fence = opts.frozenOrgs && new OrgFence({ migrationFrozen: async (org) => opts.frozenOrgs!.has(org) });
  const moves = opts.moves?.({ cfg, registry, manager, limiter, txRegistry });
  const server: Server = buildServer({ cfg, registry, manager, txRegistry, limiter, quota, fence, relay: opts.relay, onDeleteApp: opts.onDeleteApp, moves, ensureServed: opts.ensureServed });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    registryFile,
    dbDir: cfg.dbDir,
    parts: { cfg, manager, txRegistry, limiter },
    setRegistry: (entries) => {
      writeFileSync(registryFile, JSON.stringify(entries));
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await manager.closeAll();
    },
  };
}

export async function call(
  baseUrl: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
