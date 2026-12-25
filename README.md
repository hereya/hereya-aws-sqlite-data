# dilaya/aws-sqlite-data

Hereya package (`iac: cdk`, `infra: aws`) providing **durable multi-tenant SQLite storage**
for Dilaya v2: one SQLite file per app on a self-healing EC2 Spot singleton, continuously
replicated to S3 by Litestream, served through an IAM-authorized (SigV4) HTTP "Data API"
behind API Gateway. Durable storage / disposable compute: the instance can die at any time;
the source of truth is S3.

## Architecture

```
connector Lambda ──SigV4──▶ API Gateway (HTTP API, IAM auth)
                              │ VPC Link v2 + Cloud Map (no load balancer)
                              ▼
                EC2 ASG singleton (Spot, t4g, AL2023 arm64, SSM-only)
                  └─ Data API service (Node 24, bundled)
                       ├─ one CHILD PROCESS per app db (SIGKILL = timeout)
                       ├─ litestream child: WAL → s3://bucket/<org>/<app>/app.db
                       ├─ registry poller/hot-add (DynamoDB, fail-closed)
                       └─ CloudWatch heartbeat (dead-man) ─▶ alarm ─▶ SNS ─▶ Telegram
```

- **Boot (strict)**: registry scan → `litestream restore` every active app **→ only then**
  bind HTTP → start replication → register in Cloud Map.
- **Timeouts**: per-request SQL deadline enforced by SIGKILLing the app's executor process —
  the only mechanism that stops a runaway query inside a single native `sqlite3_step`
  (worker-thread `terminate()` cannot; verified).
- **Isolation**: per-app in-flight cap (429) + global cap; ATTACH/DETACH/`VACUUM INTO`/
  write-PRAGMAs rejected; org/app pairs revalidated against the registry on EVERY request
  (defense in depth — the API never trusts its caller).
- **The databases' own disk is encrypted at rest** (root EBS volume, AWS-managed `aws/ebs` key),
  matching the replica bucket — which had been encrypted all along, so until 2026-08-25 the copy
  that travels was protected while the original was not. Size and encryption are both stated by
  the launch template (`rootVolumeGb`, default 30 GB); no customer-managed key is wired in, on
  purpose — see invariant 14 in CLAUDE.md.
- **App lifecycle is runtime**: adding an app = a DynamoDB registry row (`org_id`,
  `sk=app#<appId>`, `status=active`) — discovered by poll, `POST /admin/sync`, or
  request-path hot-add (restore-before-first-query). Never a CDK redeploy.
- **Six alarms on one topic** (`AlertTopic` → the `HeartbeatRelay`, built when its Telegram pair OR `alarmConnectorFunctionArn` is set — Telegram and the ops-agent wake are independent, optional halves):
  `<stack>-heartbeat` and `<stack>-no-instance` watch liveness (dead-man treatment — missing data
  BREACHES); `<stack>-registry-system-errors` and `<stack>-registry-throttles` watch the registry
  table's `SystemErrors`/`ThrottledRequests` (≥1 over 5 min, missing data is HEALTHY);
  `<stack>-memory-headroom` and `<stack>-disk-headroom` watch the two resources that decide how
  many apps this VM can hold (missing data is NOT breaching — silence there means the heartbeat
  stopped, and that alarm already pages). The disk one is the odd member of the family: it is the
  only resource nothing can give back, since an evicted app keeps its file, so its curve only ever
  goes up and a full volume is `SQLITE_FULL` for every org at once. The registry
  pair exists because that table resolves *every* customer database: a throttle on it breaks all of
  them at once, and it is invisible everywhere else — it is not a Lambda error and yields no gateway
  5xx when the caller retries. The relay announces every ALARM but suppresses a **birth-OK**
  (`INSUFFICIENT_DATA → OK`, `lib/heartbeat-relay/announce.js`), or each deploy that creates alarms
  would send one "recovered" per alarm; the per-alarm wording lives in `format.js`, so a registry
  throttle is never announced as a dead heartbeat.
- **Access log on the gateway stage** (`HttpApiAccessLogs`, 7-day retention): one JSON line per
  request with `routeKey`/`status`/`integrationStatus`/`integrationErrorMessage`/`sourceIp`/
  `requestId`. Same field set as the connector's API. The alarms above count failures; this is the
  only place that *names* one — an `integrationStatus` of `-` on a 5xx means the request never
  reached the VM, which is a different fault from one the VM answered. Added 2026-08-28: this
  gateway serves every app's database of every org and was the last of the three without it, so its
  5xx were unattributable by construction (20 087 requests/24 h, 2 of them 5xx, nothing to say
  which). Retention is short on purpose — these lines are only read to explain a 5xx a metric window
  already surfaced.

## HTTP API (all routes IAM-authorized)

| Route | Body | Notes |
|---|---|---|
| `POST /query` | `{org_id, app_id, sql, params?, transactionId?}` | typed params/records mirror the RDS Data API `SqlParameter`/`Field` shapes; 1MiB response cap |
| `POST /batch-execute` | `{org_id, app_id, sql, parameterSets, transactionId?}` | chunked inserts |
| `POST /tx/begin\|commit\|rollback` | `{org_id, app_id, transactionId?}` | tx ids are pair-scoped; idle 15s / max 60s; autocommit writes of the app wait while one is open (below) |
| `POST /admin/sync` | `{}` | reconcile served apps against the registry now |
| `POST /admin/delete-app` | `{org_id, app_id}` | tears down the app's local db (close executor, drop from litestream, delete local file); **S3 replica retained**; used by the connector's `drop-schema` |
| `POST /admin/move-app` | `{org_id, app_id, to_cell, force?}` | moves ONE app's database to another cell, live (see CLAUDE.md "Moving one database"). Answers `{status: "moved"\|"resumed", fromCell, toCell, version, pauseMs, reason?}`; **409 `MOVE_ABORTED`** when nothing was changed (open transaction, database above `MOVE_MAX_BYTES` without `force`). Any cell may be asked: the relay carries it to the holder |
| `POST /admin/drain-cell` | `{cell, action:"start", to_cell, big?, leave?}` or `{cell, action:"stop"}` | writes (or lifts) the ORDER to empty a cell into another; the draining cell then moves its apps 8 at a time, and leaves Cloud Map once empty unless `leave:false` (see CLAUDE.md "Emptying a cell"). `big`: `skip` (default) leaves databases above `MOVE_MAX_BYTES` in place, `force` moves them too. Answers `{cellId, instances, order, progress}`; 400 when the target has no serving instance or is itself being drained |
| `POST /admin/drain-status` | `{cell?}` | `{cells: [{cellId, instances, order, progress}]}` — one cell, or every cell the directory knows. `progress.state`: `draining` \| `empty` \| `blocked` (+ `held`, `moved`, `failed`, `skippedBig`, `inCloudMap`, `lastError`) |
| `GET /stats?org_id&app_id` | – | `{dbSizeBytes}` (db + WAL on disk); used by the connector's `get-usage-report` |
| `GET /health` | – | status, apps, litestream up/down, vec (sqlite-vec version) |

**Error answers.** Every refusal is `{"error": {"code", "message", "kind"}}` with the HTTP status of
its `code`. `code` and `message` are what they always were — for `SQL_ERROR` the message is SQLite's
own text, verbatim. `kind` (since 0.1.67) is an engine-neutral name for what went wrong, so a client
can tell a missing table from a duplicate key without matching SQLite's wording
(`service/src/error-kind.ts`). For a statement error it comes from SQLite's extended result code when
the executor has one, else from the message:

| `kind` | from |
|---|---|
| `TABLE_NOT_FOUND` | "no such table" |
| `COLUMN_NOT_FOUND` | "no such column", "has no column named" |
| `UNIQUE_VIOLATION` | `SQLITE_CONSTRAINT_UNIQUE` / `_PRIMARYKEY` / `_ROWID`; "UNIQUE constraint failed" |
| `FOREIGN_KEY_VIOLATION` | `SQLITE_CONSTRAINT_FOREIGNKEY`; "FOREIGN KEY constraint failed" |
| `NOT_NULL_VIOLATION` | `SQLITE_CONSTRAINT_NOTNULL`; "NOT NULL constraint failed" |
| `CHECK_VIOLATION` | `SQLITE_CONSTRAINT_CHECK`; "CHECK constraint failed" |
| `ALREADY_EXISTS` | "already exists", "there is already a … named", "duplicate column name" |
| `SYNTAX` | "syntax error", "incomplete input", "unrecognized token" |
| `LOCKED` | `SQLITE_BUSY` / `SQLITE_LOCKED` (and extensions); "database is locked" — incl. a write held past the busy timeout behind an open transaction |
| `READ_ONLY` | `SQLITE_READONLY` (and extensions); "readonly database" |
| `TYPE_MISMATCH` | `SQLITE_MISMATCH`, `SQLITE_CONSTRAINT_DATATYPE`; "datatype mismatch", "cannot store … value in … column" |
| `QUOTA_EXCEEDED` | code `DB_QUOTA_EXCEEDED` |
| `TIMEOUT` | code `QUERY_TIMEOUT` |
| `FORBIDDEN_STATEMENT` | code `SQL_FORBIDDEN` (the SQL guard) |
| `OTHER` | anything else, including every refusal that is not about a statement (auth, throttling, transactions, availability) |

The set may grow; a client must treat an unknown `kind` as `OTHER`. A relayed answer is the
holder's own body, so during a roll an older cell's answer may lack `kind` — fall back to `code` +
`message` then.

**Explicit transactions.** One at a time per app (`/tx/begin` while one is open → 400). A
transaction holds SQLite's write lock from BEGIN to COMMIT/ROLLBACK, across requests. While it is
open, the app's **autocommit writes wait in the service's queue** and run, in arrival order, as
soon as it ends (commit, rollback, or expiry after 15 s idle / 60 s in total); reads and the
transaction's own statements are not delayed. A write still waiting after the busy timeout (5 s)
is answered `400 SQL_ERROR "database is locked"` — the answer it always got — and is not run.
(They used to be handed to the app's single executor
process, where they blocked the transaction itself for the busy timeout and then failed
`database is locked` — see CLAUDE.md "An open transaction holds the app's autocommit writes".)
Journal: `{"type":"tx-hold", appKey, event, held, waitedMs}`.

**Memory of the executors (measured, not limited).** The memory of each app's process is read from
`/proc/<pid>/status` (Linux only) every 100 ms while a statement runs and once as it ends, without the
answer waiting for it. Journal, never with SQL or values:
`{"type":"child-memory","event":"request-peak", appKey, peakMb, basis, growthMb, ms, children, childrenMb}`
when a statement took its process over `CHILD_MEMORY_LOG_MB` (default 200), or made it grow by 64 MB or
more — not when it merely ran on one that was already big. `basis`: `kernel` = the kernel's own peak
(VmHWM), and no other statement can have caused it; `shared` = the same, but another statement ran before
it could be read and may be the cause; `sampled` = the largest size seen, possibly below the true peak.
`growthMb` is 0 when the size before is not known. `children`/`childrenMb` are all the live executors.
Once a minute while there is one:
`{"type":"child-memory","event":"summary", children, totalMb, largestMb, largestPeakMb, availableMb}`
(`largestPeakMb`: the highest a live executor ever reached). Each parameter set of a batch is a statement.

**Org database quota.** `/query` and `/batch-execute` refuse a write with `DB_QUOTA_EXCEEDED`
(429) once the org's databases reach `maxDbMb`, read off the registry's `sk='org'` row (dilaya.eu
decides the number, the connector caches it there). This is where the cap has to live: a per-app
Lambda calls this API directly with its own capability token, so the connector never sees those
statements. Doctrine — no cap set / unreadable = **no limit** (fail open); nothing is ever
deleted; reads and space-freeing statements (`DELETE`/`DROP`/`VACUUM`) always pass; usage is the
measured size of the org's db files (main file only — `VACUUM` writes through the WAL, so
counting the WAL would make freeing space look like growth), cached 5–120 s depending on how
close the org is to its cap.

**Vector search (sqlite-vec).** The pinned `vec0` loadable extension is preloaded at the driver
level on every app connection: tenant SQL can `CREATE VIRTUAL TABLE t USING vec0(embedding
float[N])` and run KNN (`WHERE embedding MATCH :q ORDER BY distance LIMIT k`), but
`load_extension()` itself is never available to tenant SQL (loading is re-disabled right after the
preload). Boot fail-fasts if the extension doesn't load (`vec_version()` self-check).

## Package contract

Inputs (env/`-p`): `dbInstanceType` (t4g.micro; historical name `instanceType`), `autoDelete`, `servicePort`, `sqlTimeoutMs`,
`maxInflightPerApp`, `maxLiveWorkers`, `registryPollSeconds`, `litestreamSyncIntervalMs`,
`litestreamRetention`, `litestreamL0Retention`, `litestreamL0RetentionCheckInterval`,
`litestreamLevelIntervals`, `amiId`, `telegramBotTokenParam` (SSM SecureString *name*),
`telegramChatId`, `alarmConnectorFunctionArn` (the connector Lambda the relay wakes on each alarm
transition, with the connector package's own envelope — the connector lands it in the ops console;
wake-only is valid, Telegram is optional since 0.1.70).

**The housekeeping cadences are the S3 request bill; `litestreamSyncIntervalMs` is the loss
window. They are different axes.** Litestream runs the L0 retention sweep and each compaction
level as a *fixed timer per database*, whether or not that database was written to, and every
tick LISTs the replica prefix. So the cost tracks the NUMBER OF APPS, not traffic: a database
untouched for three weeks pays the same as a busy one. Measured on the production fleet over
2026-08-01..24 (69 active databases, litestream defaults): **16 520 269 `ListBucket` = 82.60 USD**
against **50 745 `PutObject` = 0.25 USD** — 99.7 % of the S3 request bill was looking, not
writing. The modelled rate at the defaults (L0 sweep 15s + L1 30s + L2 5m + L3 1h + snapshot 6h
= 8 956 LISTs/db/day x 69) lands within 11 % of the measured 688 344/day, and that arithmetic
also proves the 1 s replication loop does **not** list: if it did, it alone would bill 5.96 M/day,
8.7x the whole observed total.

The consequence is worth stating plainly, because it inverts the obvious move: **raising
`litestreamSyncIntervalMs` buys almost nothing and costs durability**, while slowing the
housekeeping intervals buys nearly all of it and costs only restore speed — the loss window on a
brutal VM death stays exactly `litestreamSyncIntervalMs`.

**One combination here loses DATA rather than money, and the service refuses to boot on it.**
`litestreamL0Retention` must be at least **2x** the level-1 interval: a transaction lands in L0
first and may only be swept once level 1 has merged it, so a shorter retention deletes writes that
were never copied anywhere else — and nothing reports it, since litestream keeps replicating and
every metric stays green until the day someone restores. Equal is not enough either: a file written
just after a compaction waits nearly a full interval for the next one, so an equal retention races
with it. The pair is easy to get wrong *by accident* precisely because the two values are tuned for
opposite reasons — slowing compaction is what saves the money, and the retention is the one you
forget to move with it. Hence `assertL0RetentionCoversL1` at boot rather than this paragraph: a
README cannot fail a deploy. Litestream's own config parsing is non-strict, so a key it does not recognise is
dropped in silence and the built-in default applies — which is why the service validates these
durations at boot and refuses to start on a malformed one, and why the test suite asserts
against the running daemon's reported intervals rather than merely against a config that parses.

**`amiId` — the VM image is pinned.** Default = a specific AL2023 arm64 image of eu-west-1
(`PINNED_AMI_ID` in `lib/ami-pin.ts`), *not* "the latest one". Replacing the
instance costs ~60 s with no Data API for every org, so it must never happen as a side effect:
with `latestAmazonLinux2023()` the image was re-resolved at every deploy, and the first deploy
after any AWS publication (~monthly) rolled production. Move the OS deliberately — bump
`PINNED_AMI_ID`, publish, roll out via a connector release — and announce it. Cost of the pin: OS
security patches arrive when we roll it, not by accident. `amiId=latest` restores the old
auto-resolving behaviour. The pin is per region (`PINNED_AMI_IDS`: eu-west-1 and ca-central-1, the
same AL2023 image in each); in any other region you must pass `latest` or a region-local arm64
AL2023 id (synth fails otherwise). A roll bumps every region's entry to the same image name.

**`npm run check:ami` — the half that makes the pin safe.** The pin only stays defensible if
something notices when it falls behind, so the comparison is a command rather than a line in this
file:

```bash
npm run check:ami                  # pin vs the published AL2023 — needs no EC2 permission
npm run check:ami -- --stack <n>   # also check the image the instance(s) actually run
npm run check:ami -- --all-regions # every pinned region, every stack of this package found there
```

One region per run, for the pin, the published image AND the instance lookup: `--region`, else
`AWS_REGION`, else `AWS_DEFAULT_REGION`, else eu-west-1. A `--stack` that is not in that region is
reported as such, naming the region it is in.

Exit codes are the interface: **0** in sync · **1** a newer AL2023 exists (or the instance is on
neither — a bumped pin that was published but never rolled out, which a deploy fixes) · **2** could
not determine. `2` is deliberately not `0`: a check that reports health while blind is worse than no
check. Run it before every publish, and on whatever schedule watches this package.

Outputs: `dataApiUrl`, `awsRegion`, `registryTableName`, `sqliteReplicaBucketName`,
`iamPolicySqliteDataApi` (execute-api:Invoke), `iamPolicySqliteRegistry` (DDB writes) —
the `iamPolicy*` outputs auto-attach to the consuming app's Lambda role.

### Watched tables: "this table changed" notices (0.1.73)

An app whose registry row carries **`watchedTables`** has its writes to those tables announced on
an SQS queue. No row carries it = nothing is installed in any executor and nothing is sent.

| What | Exactly |
|---|---|
| Registry field | `watchedTables` on the app row (`org_id`, `app#<appId>`): a DynamoDB **String Set** of table names (case-insensitive). `ADD` / `DELETE` it with `UpdateItem`; DynamoDB drops the attribute with its last name |
| Starting to watch | write the field, wait **60 s** (30 s of registry cache + the 20 s a statement may run + a margin), THEN take the baseline. An open transaction needs no longer wait: its COMMIT reports |
| Queue | `<stackName>-changes` (standard; visibility 6 min, so a consumer's timeout must not exceed that; 14 days). After 5 failures a notice goes to `<stackName>-changes-dlq` |
| Consumer's rights | not an output: `iamPolicy*` outputs reach every role of the connector, authorizers included. `dilaya-aws-mcp-connector-lambda` grants its main Lambda alone, from the names above |
| Message | `{"v":1,"type":"tables-changed","orgId":"…","appId":"…","tables":["…"]}`; **no `tables` = re-read everything the app watches** |
| Delay | 5 s after the last write, 30 s after the first at most; one notice per app |
| Guarantees | at least once, no order, false positives possible: re-read and compare, never act on the notice itself |
| Off switch | `PutItem {org_id:"_watch", sk:"switch", off:true}` in the registry table: detection stops on every cell within `registryPollSeconds`, no machine replaced. Delete the row to resume; every watched app is then re-read once |

Alarms: `<stack>-change-notice-age` (a cell cannot reach the queue), `<stack>-change-queue-age`
(nobody consumes it), `<stack>-change-set-aside` (the consumer kept failing).

### Node 24.24.0: SQLite 3.53.4 becomes 3.54.1 (0.1.73)

One statement that used to pass is now refused with `SQL_ERROR`: `ALTER TABLE` may no longer create a
column named like the row id. `ADD COLUMN rowid` / `oid` / `_rowid_` answers "cannot add rowid
alias", and `RENAME COLUMN x TO _rowid_` (or the two others) "cannot rename to rowid alias".
`CREATE TABLE` with such a column still works.

## Development

```bash
npm install
npm test              # unit + integration + CDK assertions (downloads Node 24 + sqlite-vec toolchain)
npm run typecheck
npm run build-service # dist/service.tar.gz (hermetic: pinned sha256 Node + litestream + sqlite-vec)
node scripts/prefetch-toolchain.mjs # optional: fill the build cache from the S3 mirror / public URLs with retry (what a deploy does first)
```

Local service without AWS: `REGISTRY_MODE=file REGISTRY_FILE=... LITESTREAM_DISABLED=1 DB_DIR=... node --experimental-strip-types service/src/main.ts` (or use the toolchain node).

## Acceptance / chaos scripts (`scripts/acceptance/`, run against a deployed stack)

```bash
node scripts/acceptance/canary.mjs <dataApiUrl> <registryTable>   # signed round-trip + forged-pair 403
node scripts/acceptance/kill-instance.mjs <stackName>             # terminate → auto-recovery with data intact
node scripts/acceptance/kill-process.mjs <stackName>              # SIGKILL → systemd restart, no ASG event
node scripts/acceptance/cut-network.mjs <stackName>               # SG swap → dead-man ALARM → restore → OK
node scripts/acceptance/quota.mjs <dataApiUrl> <registryTable>    # db cap: refused past it, reads/DELETE/VACUUM still pass, lifting it unblocks
node scripts/acceptance/noisy-neighbor.mjs <stackName>            # flood one app → other app unaffected
.toolchain/node/bin/node scripts/acceptance/restore-legacy-0-3.mjs <stackName>  # 0.3-format replica restored by the 0.5 service
.toolchain/node/bin/node scripts/acceptance/watched-trial.mjs dilayadev-<name> <step>  # watched tables, step by step (its header has the whole trial, up and back)
```

## Ops runbook

- **Normal service update**: a CDK deploy with a new `service.tar.gz` **replaces the instance
  automatically** (the artifact hash in user-data versions the launch template; the ASG rolling
  update terminates the old instance, then launches the new one — ~1 min write gap, restore from
  local files). No manual bounce needed since 0.1.8.
- **Service-only update (no CDK, emergency path)**: build `service.tar.gz`, upload to any readable
  S3 spot, update the `/<stack>/service-artifact` SSM parameter, then either restart the service
  via SSM (`systemctl restart dilaya-data-api` after re-running the fetch steps) or terminate the
  instance and let the ASG rebuild from the parameter.
- **Remove an app**: flip its registry row `status` (or delete the row) → the poller (or
  `/admin/sync`) closes it and deletes the LOCAL file. The **S3 replica is retained** as the
  durable archive; deleting `s3://bucket/<org>/<app>/` is a deliberate manual op.
- **Never** add S3 lifecycle rules or versioning to the replica bucket, and never mount the
  db files over the network — Litestream owns retention; only the Data API touches the files.
- **Spot loss window**: ≈ the litestream sync interval (1s default) on hard kills; clean
  interruptions drain (503 + final sync) to ~zero.
- Capacity rebalance stays OFF (two concurrent litestream writers on one generation path
  would corrupt it). Future overlap-style replacement requires the documented DDB lease.
- **`cdk destroy` caveat (mitigated)**: stack deletion terminates the instance without a
  drain, so its Cloud Map registration survives and would block the discovery-service
  deletion. A custom resource (`CloudMapDeregisterOnDelete`) now force-deregisters any
  lingering instances before the service is deleted — destroy completes in one pass. It
  fails open, so if deregistration itself errors the old manual runbook still applies:
  `aws servicediscovery list-instances --service-id <id>`, deregister each, re-run destroy.
- **Purchasing**: on-demand by default. Spot (`spotPercentage=100`) is cheaper but was
  observed unfulfillable across 2 AZs + 2 instance sizes for >10 min in eu-west-1 — accept
  open-ended outages before enabling it.
