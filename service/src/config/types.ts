export interface Config {
  port: number;
  dbDir: string;
  registryMode: "file" | "ddb";
  registryFile: string;
  registryTable: string;
  awsRegion: string;
  sqlTimeoutMs: number;
  txOpTimeoutMs: number;
  maxInflightPerApp: number;
  maxInflightTotal: number;
  maxLiveWorkers: number;
  /** How long a new app waits for a worker when none can be evicted; then 503. */
  workerWaitMs?: number;
  /** A statement whose executor goes over this many MB is logged (child-memory.ts). Limits nothing. */
  childMemoryLogMb: number;
  txIdleMs: number;
  txMaxMs: number;
  maxResponseBytes: number;
  maxRequestBytes: number;
  maxSqlBytes: number;
  registryCacheMs: number;
  registryPollSeconds: number;
  /** How long an org's `maxDbMb` stays trusted before it is re-read (quota.ts).
   *  Raising a cap for a blocked customer must take effect in seconds, not
   *  minutes — hence a short TTL on a cheap single-item read. */
  orgQuotaCacheMs: number;
  /** How long an org's migration freeze stays trusted (fence.ts) — the delay
   *  before a freeze bites on this cell. Read off the same org row. */
  orgFenceCacheMs: number;
  litestreamDisabled: boolean;
  litestreamBin: string;
  litestreamConfigPath: string;
  /** Litestream's control socket — what lets ONE database join or leave the
   *  running daemon without restarting it for all the others. Defaults to
   *  `litestream.sock` beside the config file; `LITESTREAM_SOCKET_PATH=off`, or
   *  a path too long for a unix socket, leaves it empty = every change bounces. */
  litestreamSocketPath: string;
  replicaBaseUrl: string;
  litestreamSyncIntervalMs: number;
  litestreamRetention: string;
  litestreamSnapshotInterval: string;
  /** Housekeeping cadences. These drive the S3 REQUEST bill, not durability:
   *  litestream runs each of them as a FIXED timer per database, whether or not
   *  that database was written to, and each tick LISTs the replica prefix. The
   *  loss window on a brutal VM death is set by `sync-interval` alone — these
   *  only change how promptly L0 files are merged and swept, i.e. restore
   *  speed. Measured 2026-08-24: at litestream's OWN defaults (L0 sweep 15s,
   *  L1 30s, L2 5m, L3 1h) the fleet billed 16.5M ListBucket calls in 24 days
   *  (82.60 USD) against 50k PutObject (0.25 USD) — 99.7% of the S3 request
   *  bill was looking, not writing. Hence the slower cadence shipped below.
   *  The cost is strictly linear in the NUMBER of databases and independent of
   *  traffic, so it is a per-app floor: 1.343 USD/app/month at those defaults
   *  against 0.017 at the shipped ones. */
  litestreamL0Retention: string;
  litestreamL0RetentionCheckInterval: string;
  /** Compaction intervals for levels 1..N, in order (yaml `levels[].interval`). */
  litestreamLevelIntervals: string[];
  /** How many app databases boot-restore concurrently (spec §4 steps 2-3).
   *  Invariant 2 is unchanged — EVERY app is still restored before the port
   *  binds; only the order within that window becomes concurrent.
   *  Measured on prod 2026-08-24 (instance replaced by the 0.1.19 deploy):
   *  61 apps restored SERIALLY in 72s, and the shape of that window is what
   *  matters — 54 of the 61 gaps were exactly 1s and only ONE was 14s, because
   *  a single org holds 1320 MB of the fleet's 1352 MB. So ~58 of those 72
   *  seconds were fixed per-app overhead (a litestream subprocess spawn plus
   *  S3 round-trips) paid on databases that are essentially empty. The window
   *  is LATENCY-bound, not bandwidth-bound, which is precisely the case where
   *  concurrency buys a near-linear speedup: at 8-wide the same fleet should
   *  land near the 14s floor set by that one real database.
   *  This matters because the whole window is a total outage — the Data API is
   *  unreachable for EVERY org until it ends — and it grows linearly with apps
   *  sold: ~1.15 s/app serially would be ~19 min at 1000 apps. */
  bootRestoreConcurrency: number;
  /** How often per-app write stats are persisted, ms. The hot path only
   *  touches memory; this is the cost of making that memory survive an
   *  instance replacement. 0 disables persistence entirely. */
  writeStatsFlushMs: number;
  /** Days an app may go without CHANGING its database before it leaves the
   *  litestream config (it stays served and readable — see src/eviction.ts).
   *  0 disables eviction, which is the default: it is switched on
   *  deliberately, per environment. */
  evictionIdleDays: number;
  /** How often the eviction sweep runs, ms. Nothing about it is urgent — the
   *  thing it reclaims accrues over days — so this is deliberately slow. */
  evictionSweepMs: number;
  /** Hot handover on instance replacement (t_vm_zero_cut_handover).
   *  OFF by default and never inferred: switching it on is what makes two
   *  instances overlap, so an operator decides, the same way evictionIdleDays
   *  and spotPercentage are decided. With it off, every call site behaves
   *  exactly as before. */
  handoverEnabled: boolean;
  /**
   * How long the replacement waits for proof that its predecessor stopped.
   * On timeout it proceeds ANYWAY, loudly.
   *
   * ⚠️ 15 s, not minutes, and the reason is measured rather than guessed. With
   * the ASG still terminating BEFORE launching, the predecessor is already
   * gone when we boot, so nothing will ever publish and the timeout is not the
   * exception — it is the GUARANTEED path. Every second here is then pure
   * added outage: a live trial on 2026-09-19 with the first value (120 s) sat
   * the whole two minutes before serving, which would have TRIPLED the ~60 s
   * replacement gap the feature exists to remove.
   *
   * So this number is not "how long before we give up on a hung predecessor",
   * it is "what a misconfiguration costs". The handover only pays for itself
   * once the ASG overlaps instances, and the two must be switched on together.
   */
  handoverTimeoutMs: number;
  /** How often the departing instance asks whether a replacement has announced
   *  itself. Only the FIRST observation matters — it dates the window. */
  handoverWatchMs: number;
  /**
   * How long after ITS OWN announcement the replacement keeps looking for a
   * live predecessor's acknowledgement (handover/ack.ts). Five watcher ticks:
   * long enough that one missed poll is not read as "nobody there" — which is
   * the dangerous direction — and short enough that a real fleet's ~21 s
   * restore has already absorbed it.
   */
  handoverAckMs: number;
  /**
   * The wait once a LIVE predecessor has acknowledged us. Long on purpose, and
   * free: the predecessor is still serving for the whole of it. It covers the
   * time CloudFormation takes to notice we are InService and terminate it.
   */
  handoverOverlapTimeoutMs: number;
  heartbeatEnabled: boolean;
  heartbeatPeriodSeconds: number;
  heartbeatDimension: string;
  /** CloudWatch log group the `allowed:false` audit lines are shipped to
   *  (refusals.ts). Empty = not shipped. */
  refusalLogGroup: string;
  refusalFlushMs: number;
  /** SQS queue the "these tables changed" notices go to (changes/). Empty = detection off. */
  changeQueueUrl: string;
  imdsEnabled: boolean;
  drainMs: number;
  cloudMapServiceId: string;
  /** The cell this instance belongs to (placement.ts). "0" = the origin cell. */
  cellId: string;
  /** Database moves (move/): how long an app gets to drain before the move gives up. */
  moveDrainMs: number;
  /** Above this size a move is refused unless forced: the target's restore would outlast the hold. */
  moveMaxBytes: number;
  /** How long the cell an app LEFT keeps its files (set aside under `_moved/`). */
  moveKeepMs: number;
  // Per-request capability token (spec §6 caller-binding). The shared HMAC
  // secret is resolved at boot: from Secrets Manager when CAPABILITY_SECRET_ARN
  // is set (prod), else from the CAPABILITY_SECRET env var (local/tests). Empty
  // is only tolerated when enforcement is off (rollout-compat window).
  capabilitySecret: string;
  capabilityEnforce: boolean;
}
