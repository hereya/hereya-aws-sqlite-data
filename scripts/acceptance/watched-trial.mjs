// Watched tables on a REAL machine (0.1.73) — throwaway stack, made-up data only.
//
//   .toolchain/node/bin/node scripts/acceptance/watched-trial.mjs <stack> <step>
//
//   seed        two made-up apps, one of them watching its table `orders` (~1 min)
//   boot        versions, service, queue address, data kept across the deploy (~1 min)
//   notice      a watched write arrives in the queue, an unwatched one does not (~2 min)
//   switch      the off switch silences it, and its return re-reads the app (~4 min)
//   restart     a service restart loses no change: the app is re-read (~2 min)
//   permission  sqs:SendMessage refused under writes: writes go on, the age alarm
//               rings, then clears once it is restored (~30 min)
//   delay       does a message delayed by 15 min trip `change-queue-age`? (~35 min)
//   latency     write latency: unwatched app, watched app's other table, watched table (~1 min)
//   restore     only if `switch` or `permission` was killed half way
//
// Steps are independent once `seed` has run (it can be run again), but never run
// two at once: they share the queue, and each one EMPTIES it. What no test can
// see: the role's real grant, the real queue and its metric, the alarms, and the
// cost of a write on the real machine.
//
// `permission` ADDS an inline Deny to the instance role rather than editing the
// policy CloudFormation owns: same refusal, no drift. ⚠️ Left behind, it blocks
// the stack's deletion; the step removes it even when it fails or is interrupted.
//
// THE WHOLE TRIAL. The stack name must start with `dilayadev-`: anything else is
// refused before the first AWS call. handoverEnabled=true is production's value.
//
//   export AWS_PROFILE=<profile> AWS_REGION=eu-west-1 STACK_NAME=dilayadev-watched
//   export autoDelete=true handoverEnabled=true
//   T="$PWD/.toolchain/node/bin/node $PWD/scripts/acceptance/watched-trial.mjs $STACK_NAME"  # from the 0.1.73 checkout
//   git worktree add --detach ../sqlite-0172 v0.1.72 && (cd ../sqlite-0172 && npm ci)
//
//   # 1. today's version, with data and a baseline
//   (cd ../sqlite-0172 && npx cdk deploy --require-approval never)
//   sh -c "$T seed" && sh -c "$T boot" && sh -c "$T latency"
//   # 2. 0.1.72 -> 0.1.73 (from this checkout)
//   npx cdk diff ; npx cdk deploy --require-approval never
//   for s in boot notice switch restart latency permission delay; do sh -c "$T $s" || break; done
//   # 3. back to 0.1.72: the way out of a bad evening. Data must still be there.
//   (cd ../sqlite-0172 && npx cdk deploy --require-approval never) && sh -c "$T boot"
//   # 4. forward again, at least 60 s later (SQS refuses a queue name deleted less than 60 s ago)
//   sleep 60 ; npx cdk deploy --require-approval never && sh -c "$T boot" && sh -c "$T notice"
//   # 5. destroy everything, bucket and table included (autoDelete=true)
//   npx cdk destroy --force && git worktree remove ../sqlite-0172
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const STEPS = ["seed", "boot", "notice", "switch", "restart", "permission", "delay", "latency", "restore"];
const [, , stackName = "", step = ""] = process.argv;
if (!/^dilayadev-[a-z0-9-]+$/i.test(stackName) || /prod/i.test(stackName)) {
  console.error(`refused: "${stackName}" is not a throwaway stack (its name must start with dilayadev-)`);
  process.exit(2);
}
if (!STEPS.includes(step)) {
  console.error(`usage: watched-trial.mjs <dilayadev-…> <${STEPS.join("|")}>`);
  process.exit(2);
}
// Loaded only now: nothing can reach AWS before the name is accepted.
const { DeleteItemCommand, DynamoDBClient, PutItemCommand } = await import("@aws-sdk/client-dynamodb");
const { DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } = await import("@aws-sdk/client-sqs");
const { signedCall } = await import("./signed-call.mjs");
const { asgInstanceId, stackOutputs, waitFor } = await import("./stack-info.mjs");

const region = process.env.AWS_REGION ?? "eu-west-1";
const outputs = stackOutputs(stackName, region);
const ddb = new DynamoDBClient({ region });
const sqs = new SQSClient({ region });
const ORG = "trial-org";
const WATCHED = "trial-watched"; // watches `orders`, not `journal`
const PLAIN = "trial-plain"; // watches nothing
const DENY = "watched-trial-deny";
const NOTICE_ALARM = `${stackName}-change-notice-age`;
const QUEUE_ALARM = `${stackName}-change-queue-age`;

let failures = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "✔" : "✖"} ${label}${detail ? ` — ${detail}` : ""}`);
};
const note = (text) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${text}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (since) => Math.round((Date.now() - since) / 1000);

// ASYNC on purpose: a blocking aws call would freeze the writers of `permission`
// and read as an outage.
const run = promisify(execFile);
const aws = async (args) => JSON.parse((await run("aws", [...args, "--region", region, "--output", "json"])).stdout || "null");

async function ssm(commands) {
  const { instanceId } = asgInstanceId(stackName, region);
  const parameters = JSON.stringify({ commands });
  const sent = await aws(["ssm", "send-command", "--instance-ids", instanceId, "--document-name", "AWS-RunShellScript", "--parameters", parameters]);
  const read = () => aws(["ssm", "get-command-invocation", "--command-id", sent.Command.CommandId, "--instance-id", instanceId]);
  let last;
  await waitFor("the SSM command", async () => ["Success", "Failed", "TimedOut", "Cancelled"].includes((last = await read()).Status), { timeoutMs: 300_000, intervalMs: 2000 });
  if (last.Status !== "Success") throw new Error(`on the machine: ${last.Status} ${last.StandardErrorContent}`);
  return last.StandardOutputContent.trim();
}

// --- the Data API -----------------------------------------------------------
const query = (appId, sql) =>
  Promise.race([signedCall(outputs.dataApiUrl, "/query", { org_id: ORG, app_id: appId, sql }, region), sleep(15_000).then(() => ({ status: 0, body: "timeout" }))])
    .catch((err) => ({ status: 0, body: err.message }));
async function must(appId, sql) {
  const res = await query(appId, sql);
  if (res.status !== 200) throw new Error(`${appId}: ${sql} → ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
const insert = (table) => `INSERT INTO ${table} (label) VALUES ('made-up')`;

// --- the registry ----------------------------------------------------------
const register = (appId, tables) =>
  ddb.send(new PutItemCommand({
    TableName: outputs.registryTableName,
    Item: {
      org_id: { S: ORG }, sk: { S: `app#${appId}` }, appId: { S: appId }, name: { S: appId },
      status: { S: "active" }, created_at: { S: new Date().toISOString() },
      ...(tables && { watchedTables: { SS: tables } }),
    },
  }));
const SWITCH = { org_id: { S: "_watch" }, sk: { S: "switch" } };
const switchOff = () => ddb.send(new PutItemCommand({ TableName: outputs.registryTableName, Item: { ...SWITCH, off: { BOOL: true } } }));
const switchOn = () => ddb.send(new DeleteItemCommand({ TableName: outputs.registryTableName, Key: SWITCH }));

// --- the queue: this script plays the engine --------------------------------
let queueUrl;
const queue = async () => (queueUrl ??= (await sqs.send(new GetQueueUrlCommand({ QueueName: `${stackName}-changes` }))).QueueUrl);

/** Takes and deletes messages for `ms`, or until one satisfies `until`. */
async function listen(ms, until = () => false) {
  const QueueUrl = await queue();
  const end = Date.now() + ms;
  const got = [];
  while (Date.now() < end) {
    const WaitTimeSeconds = Math.max(1, Math.min(10, Math.ceil((end - Date.now()) / 1000)));
    const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds }));
    for (const m of Messages) {
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }));
      got.push(JSON.parse(m.Body));
    }
    if (got.some(until)) break;
  }
  return got;
}
/** Until 40 s pass with nothing: longer than any grouping. */
async function empty() {
  note("emptying the queue");
  for (let i = 0; i < 10; i++) if ((await listen(40_000, () => true)).length === 0) return;
  throw new Error("the queue never empties: is another step running?");
}
const of = (appId) => (n) => n.orgId === ORG && n.appId === appId;
const named = (n) => of(WATCHED)(n) && n.tables?.join() === "orders";
const reread = (n) => of(WATCHED)(n) && n.tables === undefined;

// --- alarms ------------------------------------------------------------------
const alarmState = async (name) => (await aws(["cloudwatch", "describe-alarms", "--alarm-names", name])).MetricAlarms[0]?.StateValue ?? "MISSING";
const rangSince = async (name, since) =>
  (await aws(["cloudwatch", "describe-alarm-history", "--alarm-name", name, "--history-item-type", "StateUpdate", "--start-date", new Date(since).toISOString()]))
    .AlarmHistoryItems.some((h) => JSON.parse(h.HistoryData).newState?.stateValue === "ALARM");

// --- the grant ---------------------------------------------------------------
const roleName = async () =>
  (await aws(["cloudformation", "describe-stack-resources", "--stack-name", stackName])).StackResources
    .find((r) => r.ResourceType === "AWS::IAM::Role" && r.LogicalResourceId.startsWith("InstanceRole")).PhysicalResourceId;
async function refuseSend() {
  const policy = { Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "sqs:SendMessage", Resource: "*" }] };
  await run("aws", ["iam", "put-role-policy", "--role-name", await roleName(), "--policy-name", DENY, "--policy-document", JSON.stringify(policy)]);
}
async function restoreSend() {
  await run("aws", ["iam", "delete-role-policy", "--role-name", await roleName(), "--policy-name", DENY]).catch((err) => {
    if (!/NoSuchEntity/.test(String(err.stderr))) throw err;
  });
}
/** Runs `body`, then `undo`, whatever happens — Ctrl-C included. */
async function undoing(undo, body) {
  const interrupted = () => void undo().finally(() => process.exit(130));
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    await body();
  } finally {
    await undo();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
}

const steps = {
  async seed() {
    await register(WATCHED, ["orders"]);
    await register(PLAIN);
    for (const appId of [WATCHED, PLAIN]) {
      for (const table of ["orders", "journal"]) await must(appId, `CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY, label TEXT)`);
      await must(appId, "CREATE TABLE IF NOT EXISTS kept (k TEXT PRIMARY KEY)");
      await must(appId, "INSERT OR IGNORE INTO kept VALUES ('from-seed')");
    }
    check("two made-up apps are seeded", true, `${ORG}/${WATCHED} watches orders`);
  },

  async boot() {
    const out = await ssm([
      "echo versions=$(/opt/dilaya/node/bin/node -p '\"node \" + process.versions.node + \", sqlite \" + process.versions.sqlite')",
      "echo active=$(systemctl is-active dilaya-data-api)",
      "echo restarts=$(systemctl show dilaya-data-api -p NRestarts --value)",
      "echo queue=$(grep ^CHANGE_QUEUE_URL= /etc/dilaya/data-api.env | cut -d= -f2-)",
      "echo handover=$(grep ^HANDOVER_ENABLED= /etc/dilaya/data-api.env | cut -d= -f2-)",
      "echo availableMb=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)",
    ]);
    const facts = Object.fromEntries(out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    note(`${facts.versions}, ${facts.availableMb} MB available, handover ${facts.handover}`);
    note(facts.queue ? "0.1.73 or later: a change queue is wired" : "before 0.1.73: no change queue");
    check("the service runs, and did not crash since boot", facts.active === "active" && facts.restarts === "0", `${facts.active}, ${facts.restarts} restarts`);
    check("the handover setting is production's", facts.handover === "true", facts.handover);
    if (facts.queue) check("it writes to this stack's queue", facts.queue.endsWith(`/${stackName}-changes`));
    for (const appId of [WATCHED, PLAIN]) {
      const kept = await query(appId, "SELECT k FROM kept");
      check(`${appId}: the seeded row is still there`, kept.status === 200 && JSON.stringify(kept.body).includes("from-seed"), String(kept.status));
      check(`${appId}: a write passes`, (await query(appId, insert("journal"))).status === 200);
    }
  },

  async notice() {
    await empty();
    await must(PLAIN, insert("orders"));
    await must(WATCHED, insert("journal"));
    const none = await listen(45_000);
    check("no notice for an app that watches nothing, nor for another table", none.length === 0, JSON.stringify(none));
    const at = Date.now();
    await must(WATCHED, insert("orders"));
    const got = await listen(60_000, named);
    check("a watched write arrives in the queue", got.some(named), `${seconds(at)} s, ${JSON.stringify(got)}`);
    check("a notice carries names only, never data", got.length > 0 && got.every((n) => Object.keys(n).sort().join() === "appId,orgId,tables,type,v"));
  },

  async switch() {
    await empty();
    await undoing(switchOn, async () => {
      await switchOff();
      note("switched off; every cell knows within 30 s");
      await sleep(45_000);
      await must(WATCHED, insert("orders"));
      const none = await listen(45_000);
      check("switched off: a watched write says nothing", none.length === 0, JSON.stringify(none));
    });
    const at = Date.now();
    const back = await listen(90_000, reread);
    check("switched on: the app is re-read once, for what was missed", back.filter(reread).length === 1, `${seconds(at)} s, ${JSON.stringify(back)}`);
    await must(WATCHED, insert("orders"));
    check("and watched writes are announced again", (await listen(60_000, named)).some(named));
  },

  async restart() {
    await empty();
    await must(WATCHED, insert("orders")); // its notice is still in memory
    await ssm(["systemctl restart dilaya-data-api"]);
    const at = Date.now();
    await waitFor("the API to answer", async () => (await query(WATCHED, "SELECT 1")).status === 200, { timeoutMs: 120_000, intervalMs: 1000 });
    note(`answers ${seconds(at)} s after the restart command returned`);
    const got = await listen(90_000, reread);
    check("after a restart, the app is re-read: nothing is lost", got.some(reread), JSON.stringify(got));
    check("the app that watches nothing is left alone", !got.some(of(PLAIN)));
    // The machine stopping, then starting, each ask for a re-read: a write made while the second one waits is covered by it.
    await listen(20_000);
    await must(WATCHED, insert("orders"));
    check("and a new watched write is announced", (await listen(60_000, named)).some(named));
  },

  async permission() {
    await empty();
    check("the age alarm is quiet to begin with", (await alarmState(NOTICE_ALARM)) !== "ALARM");
    const before = await count();
    const sent = { ok: 0, refused: 0, slowest: 0 };
    let writing = true;
    const writer = (async () => {
      while (writing) {
        const at = Date.now();
        const ok = (await query(WATCHED, insert("orders"))).status === 200;
        sent[ok ? "ok" : "refused"]++;
        sent.slowest = Math.max(sent.slowest, Date.now() - at);
        await sleep(Math.max(0, 1000 - (Date.now() - at)));
      }
    })();
    try {
      await undoing(restoreSend, async () => {
        await refuseSend();
        const at = Date.now();
        note("sqs:SendMessage refused; one write a second goes on");
        // Notices already under way, and the seconds IAM takes to apply.
        await listen(60_000);
        const none = await listen(60_000);
        check("nothing reaches the queue any more", none.length === 0, JSON.stringify(none));
        const rang = await waitFor("ALARM", async () => (await alarmState(NOTICE_ALARM)) === "ALARM", { timeoutMs: 20 * 60_000, intervalMs: 20_000 }).then(() => true, () => false);
        check("the age alarm rings", rang, `${seconds(at)} s after the refusal`);
      });
      const at = Date.now();
      note("sqs:SendMessage restored");
      const got = await listen(5 * 60_000, of(WATCHED));
      check("the notice kept in memory leaves by itself", got.some(of(WATCHED)), `${seconds(at)} s`);
      const cleared = await waitFor("OK", async () => (await alarmState(NOTICE_ALARM)) === "OK", { timeoutMs: 15 * 60_000, intervalMs: 20_000 }).then(() => true, () => false);
      check("the age alarm clears", cleared, `${seconds(at)} s after the restoration`);
    } finally {
      writing = false;
      await writer;
    }
    check("no write was refused", sent.refused === 0, `${sent.ok} accepted, slowest ${sent.slowest} ms`);
    const added = (await count()) - before;
    check("every accepted write is in the table", added >= sent.ok, `${added} rows for ${sent.ok} writes`);
    await empty();
  },

  async delay() {
    await empty();
    // An age left by an earlier step would answer for this one.
    await waitFor("a quiet queue alarm", async () => (await alarmState(QUEUE_ALARM)) !== "ALARM", { timeoutMs: 20 * 60_000, intervalMs: 20_000 });
    const at = Date.now();
    await sqs.send(new SendMessageCommand({ QueueUrl: await queue(), DelaySeconds: 900, MessageBody: JSON.stringify({ v: 1, type: "trial-wake-up" }) }));
    note("a message is posted with SQS's longest delay, 15 min; nobody else writes");
    await sleep(14.5 * 60_000);
    // Taken the second it shows, as a live engine would.
    const got = await listen(3 * 60_000, (n) => n.type === "trial-wake-up");
    check("the delayed message arrives", got.length === 1, `${seconds(at)} s`);
    note("the metric lags: 15 more minutes before concluding");
    await sleep(15 * 60_000);
    const { Datapoints } = await aws(["cloudwatch", "get-metric-statistics", "--namespace", "AWS/SQS", "--metric-name", "ApproximateAgeOfOldestMessage",
      "--dimensions", `Name=QueueName,Value=${stackName}-changes`, "--statistics", "Maximum", "--period", "60",
      "--start-time", new Date(at).toISOString(), "--end-time", new Date().toISOString()]);
    note(`oldest age seen by CloudWatch: ${Datapoints.length ? Math.max(...Datapoints.map((d) => d.Maximum)) : "no datapoint"} (threshold 900 s)`);
    check("a 15 min delay does not trip the queue alarm", !(await rangSince(QUEUE_ALARM, at)), "if it does: raise its threshold before the engine posts wake-ups");
  },

  /** On the machine, over loopback: the gateway's own jitter would hide a few µs. */
  async latency() {
    const body = async (org, subjects) => {
      const ms = subjects.map(() => []);
      for (let i = 0; i < 1100; i++) {
        for (const [s, [app_id, table]] of subjects.entries()) {
          const at = performance.now();
          const res = await fetch("http://127.0.0.1:8080/query", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ org_id: org, app_id, sql: `INSERT INTO ${table} (label) VALUES ('made-up')` }),
          });
          await res.arrayBuffer();
          if (res.status !== 200) throw new Error(`${app_id}: ${res.status}`);
          if (i >= 100) ms[s].push(performance.now() - at); // the first ones warm up
        }
      }
      const at = (list, p) => Number(list.sort((a, b) => a - b)[Math.floor(list.length * p)].toFixed(3));
      console.log(JSON.stringify(ms.map((list) => ({ p50: at(list, 0.5), p95: at(list, 0.95), p99: at(list, 0.99) }))));
    };
    const subjects = [[PLAIN, "orders"], [WATCHED, "journal"], [WATCHED, "orders"]];
    const code = Buffer.from(`(${body})(${JSON.stringify(ORG)}, ${JSON.stringify(subjects)})`).toString("base64");
    const [plain, other, watched] = JSON.parse(await ssm([`echo ${code} | base64 -d > /tmp/watched-trial.cjs`, "/opt/dilaya/node/bin/node /tmp/watched-trial.cjs", "rm -f /tmp/watched-trial.cjs"]));
    const show = (l) => `p50 ${l.p50} ms, p95 ${l.p95} ms, p99 ${l.p99} ms`;
    note(`app that watches nothing     ${show(plain)}`);
    note(`watched app, another table   ${show(other)}`);
    note(`watched app, watched table   ${show(watched)}`);
    check("watching costs a write under 0.5 ms at the median", watched.p50 - plain.p50 < 0.5, `${((watched.p50 - plain.p50) * 1000).toFixed(0)} µs`);
  },

  async restore() {
    await switchOn();
    await restoreSend();
    check("switched on, and sqs:SendMessage allowed", true);
  },
};

async function count() {
  const body = await must(WATCHED, "SELECT count(*) AS n FROM orders");
  return Number(body.records[0][0].longValue);
}

console.log(`${step} on ${stackName}`);
try {
  await steps[step]();
} catch (err) {
  check(`${step} went to its end`, false, err.message);
}
console.log(failures === 0 ? `WATCHED TRIAL ${step}: PASS` : `WATCHED TRIAL ${step}: ${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
