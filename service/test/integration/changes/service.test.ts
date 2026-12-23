// The whole service, over HTTP, with a stand-in queue: what a customer's write
// feels (nothing), and each row of the catch-up table that lives on the machine.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import { bootService, type RunningService } from "../../../src/boot.ts";
import { loadConfig } from "../../../src/config.ts";
import { call } from "../../helpers.ts";

// A boot publishes its timings to CloudWatch: nothing here may leave this machine.
Object.assign(process.env, { AWS_ENDPOINT_URL: "http://127.0.0.1:9", AWS_ACCESS_KEY_ID: "none", AWS_SECRET_ACCESS_KEY: "none" });

const WATCHED = { org_id: "org-a", app_id: "app-1" };
const PLAIN = { org_id: "org-a", app_id: "app-2" };
const FOREVER = "SELECT max(i) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n)";
const running: RunningService[] = [];
after(() => Promise.all(running.map((s) => s.stop())));

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "changes-svc-"));
  const file = join(dir, "registry.json");
  const row = (pair: typeof WATCHED, tables?: string[]) => ({ ...pair, status: "active", watched_tables: tables });
  const setRegistry = (rows: object[]) => writeFileSync(file, JSON.stringify(rows));
  setRegistry([row(WATCHED, ["props"]), row(PLAIN)]);
  const cfg = loadConfig({
    PORT: "0", DB_DIR: join(dir, "dbs"), REGISTRY_MODE: "file", REGISTRY_FILE: file, LITESTREAM_DISABLED: "1",
    LITESTREAM_CONFIG_PATH: join(dir, "litestream.yml"), SQL_TIMEOUT_MS: "800", REGISTRY_POLL_SECONDS: "3600",
    CHANGE_QUEUE_URL: "stand-in", CELL_ID: "0",
  });
  const queue = { got: [] as Array<{ appId: string; tables?: string[] }>, send: undefined as undefined | (() => Promise<number[]>) };
  const boot = async () => {
    const svc = await bootService(cfg, {
      installSignalHandlers: false,
      changes: {
        quietMs: 150,
        maxWaitMs: 600,
        send: async (bodies) => {
          if (queue.send) return queue.send();
          queue.got.push(...bodies.map((b) => JSON.parse(b)));
          return [];
        },
      },
    });
    running.push(svc);
    const url = `http://127.0.0.1:${svc.port}`;
    return { svc, sql: (pair: typeof WATCHED, sql: string, more = {}) => call(url, "/query", { ...pair, sql, ...more }), post: (path: string, body: object) => call(url, path, body) };
  };
  /** What reached the queue since the last call, as "app:tables" ("app:*" = re-read everything). */
  const drain = async () => {
    await sleep(500);
    return queue.got.splice(0).map((n) => `${n.appId}:${n.tables?.join(",") ?? "*"}`).sort();
  };
  return { boot, queue, drain, setRegistry, row };
}

test("a burst of writes is ONE notice, with names only; an unwatched app never sends any", async () => {
  const { boot, drain } = machine();
  const { sql, post } = await boot();
  assert.deepEqual(await drain(), ["app-1:*"], "started: the watched app once, the other never");
  for (const pair of [WATCHED, PLAIN]) {
    await sql(pair, "CREATE TABLE props(id INTEGER PRIMARY KEY, client)");
    for (let i = 0; i < 10; i++) assert.equal((await sql(pair, "INSERT INTO props(client) VALUES ('Mme Untel')")).status, 200);
  }
  assert.deepEqual(await drain(), ["app-1:props"]);

  const tx = async (end: string) => {
    const transactionId = (await post("/tx/begin", WATCHED)).body.transactionId;
    await sql(WATCHED, "DELETE FROM props", { transactionId });
    const during = await drain();
    assert.equal((await post(end, { ...WATCHED, transactionId })).status, 200);
    return [during, await drain()];
  };
  assert.deepEqual(await tx("/tx/rollback"), [[], []]);
  assert.deepEqual(await tx("/tx/commit"), [[], ["app-1:props"]]);
});

test("the queue is down, then hangs: writes are normal; it comes back: nothing is lost", async () => {
  const { boot, queue, drain } = machine();
  const { sql } = await boot();
  await drain();
  await sql(WATCHED, "CREATE TABLE props(id INTEGER PRIMARY KEY, client)");
  await drain();
  let release: (failed: number[]) => void = () => {};
  queue.send = () => new Promise((resolve) => (release = resolve));
  const slowest = { ms: 0 };
  for (let i = 0; i < 40; i++) {
    const at = performance.now();
    assert.equal((await sql(WATCHED, "INSERT INTO props(client) VALUES ('x')")).status, 200);
    slowest.ms = Math.max(slowest.ms, performance.now() - at);
    await sleep(10);
  }
  assert.ok(slowest.ms < 400, `a write waited ${slowest.ms} ms while a send was hanging`);
  await sleep(300);
  queue.send = undefined;
  release([0]); // the queue refused it
  await sleep(5_200); // the first retry
  assert.deepEqual(await drain(), ["app-1:props"]);
});

test("an executor killed by the deadline: the whole app is re-read", async () => {
  const { boot, drain } = machine();
  const { sql } = await boot();
  await drain();
  assert.equal((await sql(WATCHED, FOREVER)).status, 408);
  assert.equal((await sql(PLAIN, FOREVER)).status, 408);
  assert.deepEqual(await drain(), ["app-1:*"]);
});

test("a restart loses what was in memory and re-reads each watched app, once", async () => {
  const { boot, queue, drain } = machine();
  const first = await boot();
  await drain();
  queue.send = () => Promise.reject(new Error("down"));
  await first.sql(WATCHED, "CREATE TABLE props(id)");
  await first.svc.stop();
  running.splice(running.indexOf(first.svc), 1);
  queue.send = undefined;
  await boot();
  assert.deepEqual(await drain(), ["app-1:*"]);
});

test("an app that joins a running machine (hot-add, arrival from another cell) is re-read", async () => {
  const { boot, drain, setRegistry, row } = machine();
  const { sql, post } = await boot();
  await drain();
  const third = { org_id: "org-b", app_id: "app-3" };
  const fourth = { org_id: "org-b", app_id: "app-4" };
  setRegistry([row(WATCHED, ["props"]), row(PLAIN), row(third, ["t"]), row(fourth, ["t"]), row({ org_id: "org-b", app_id: "app-5" })]);
  assert.equal((await sql(third, "SELECT 1")).status, 200);
  assert.deepEqual(await drain(), ["app-3:*"], "through its first request");
  assert.equal((await post("/admin/sync", {})).status, 200);
  assert.deepEqual(await drain(), ["app-4:*"], "through the registry poll; the unwatched one is silent");
});
