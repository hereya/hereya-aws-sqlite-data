// What a real executor reports, statement by statement (changes/detector.ts):
// every way a watched table can move, and every way it must stay silent.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AppWorker, resolveWorkerPath } from "../../../src/worker-host.ts";

const open: AppWorker[] = [];
after(() => Promise.all(open.map((w) => w.close())));

const SCHEMA = `
  CREATE TABLE props(id INTEGER PRIMARY KEY, client TEXT, statut TEXT);
  CREATE TABLE lines(id INTEGER PRIMARY KEY, pid REFERENCES props(id) ON DELETE CASCADE);
  CREATE TABLE visits(n);
  CREATE TABLE keyed(k TEXT PRIMARY KEY, v) WITHOUT ROWID;
  CREATE TABLE log(x);
  CREATE TRIGGER t AFTER INSERT ON log BEGIN UPDATE props SET statut = 'vu' WHERE id = 1; END;
  INSERT INTO props VALUES (1, 'a', 'Envoyée'), (2, 'b', 'Envoyée');
  INSERT INTO lines VALUES (1, 1);`;

async function bench(watch: string[] | undefined) {
  const state = { watch, seen: [] as string[][], gone: 0 };
  const worker = new AppWorker("o/a", join(mkdtempSync(join(tmpdir(), "changes-")), "app.db"), resolveWorkerPath(), {
    onTxInvalidated: () => void state.gone++,
    watchFor: () => state.watch,
    onChanged: (_key, tables) => void state.seen.push([...tables].sort()),
  });
  open.push(worker);
  const run = (sql: string, useTx = false, maxResponseBytes = 1e6) =>
    worker.exec({ sql, binds: {}, useTx, mode: /;\s*\S/.test(sql) ? "script" : "single", includeMetadata: false, maxResponseBytes, growBytes: null }, 1500);
  const wanted = state.watch;
  state.watch = undefined;
  await run(SCHEMA);
  state.watch = wanted;
  /** Runs it, and answers what was reported. */
  const reported = async (sql: string, useTx = false) => {
    state.seen = [];
    await run(sql, useTx);
    return state.seen.flat();
  };
  return { worker, state, run, reported };
}

test("a row of a watched table: reported; another table, no row, or a read: silence", async () => {
  const { reported } = await bench(["props"]);
  assert.deepEqual(await reported("UPDATE props SET statut = 'Acceptée' WHERE id = 1"), ["props"]);
  assert.deepEqual(await reported('INSERT INTO "PROPS"(client) VALUES (\'c\') RETURNING id'), ["props"]);
  assert.deepEqual(await reported("DELETE FROM props WHERE id = 3"), ["props"]);
  assert.deepEqual(await reported("UPDATE props SET statut = 'x' WHERE id = 999"), []);
  assert.deepEqual(await reported("INSERT INTO visits VALUES (1)"), []);
  assert.deepEqual(await reported("SELECT * FROM props"), []);
  assert.deepEqual(await reported("EXPLAIN DELETE FROM props"), []);
  assert.deepEqual(await reported("CREATE TABLE IF NOT EXISTS props(id)"), [], "run before each read by many apps");
  assert.deepEqual(await reported("VACUUM"), []);
});

test("cascade, trigger and WITHOUT ROWID", async () => {
  const { reported } = await bench(["props", "lines", "keyed"]);
  assert.deepEqual(await reported("INSERT INTO log VALUES (1)"), ["props"]);
  assert.deepEqual(await reported("INSERT OR REPLACE INTO keyed VALUES ('k', 1)"), ["keyed"]);
  assert.deepEqual(await reported("DELETE FROM props WHERE id = 1"), ["lines", "props"]);
});

test("a script; and a script that fails half-way has committed its first half", async () => {
  const { state, reported } = await bench(["props", "keyed"]);
  assert.deepEqual(await reported("INSERT INTO props(client) VALUES ('s'); INSERT INTO visits VALUES (2)"), ["props"]);
  await assert.rejects(reported("INSERT INTO props(client) VALUES ('s'); INSERT INTO nowhere VALUES (2)"));
  assert.deepEqual(state.seen, [["props"]]);
  assert.deepEqual(await reported("BEGIN; INSERT INTO keyed VALUES ('b', 1); COMMIT;"), ["keyed"]);
});

test("a rebuilt table: in one script, and step by step", async () => {
  const { reported } = await bench(["props"]);
  await reported("DROP TRIGGER t"); // SQLite refuses to rename onto a table a trigger is waiting for
  assert.deepEqual(
    await reported("CREATE TABLE n1(id INTEGER PRIMARY KEY, client, statut); INSERT INTO n1 SELECT * FROM props; DROP TABLE props; ALTER TABLE n1 RENAME TO props"),
    ["props"],
  );
  await reported("CREATE TABLE n2(id INTEGER PRIMARY KEY, client, statut)");
  assert.deepEqual(await reported("DROP TABLE props"), ["props"]);
  assert.deepEqual(await reported("ALTER TABLE n2 RENAME TO props"), ["props"], "the last step never names the watched table");
  assert.deepEqual(await reported("DROP TABLE props"), ["props"]);
  assert.deepEqual(await reported("CREATE TABLE props AS SELECT 1 AS id"), ["props"], "filled without a single INSERT");
});

test("a transaction reports at its COMMIT, once; a ROLLBACK reports nothing", async () => {
  const { worker, state, reported } = await bench(["props"]);
  await worker.control("begin", 1000);
  assert.deepEqual(await reported("UPDATE props SET statut = 'x' WHERE id = 1", true), []);
  assert.deepEqual(await reported("INSERT INTO visits VALUES (1)", true), []);
  await worker.control("commit", 1000);
  assert.deepEqual(state.seen, [["props"]]);

  state.seen = [];
  await worker.control("begin", 1000);
  await reported("UPDATE props SET statut = 'y'; ALTER TABLE props ADD COLUMN z", true);
  await worker.control("rollback", 1000);
  assert.deepEqual(state.seen, []);
  assert.deepEqual(await reported("ALTER TABLE props ADD COLUMN z"), ["props"], "same version number as the undone one");

  state.seen = [];
  await worker.control("begin", 1000);
  await reported("SELECT * FROM props", true);
  await worker.control("commit", 1000);
  assert.deepEqual(state.seen, [], "a transaction that only read says nothing");
});

test("watching starts while a transaction is open: its COMMIT reports, it wrote unseen", async () => {
  const { worker, state, reported } = await bench(undefined);
  await worker.control("begin", 1000);
  await reported("UPDATE props SET statut = 'x' WHERE id = 1", true);
  state.watch = ["props"];
  await worker.control("commit", 1000);
  assert.deepEqual(state.seen, [["props"]]);
  // …and a list that grows meanwhile.
  state.seen = [];
  await worker.control("begin", 1000);
  await reported("INSERT INTO keyed VALUES ('z', 1)", true);
  state.watch = ["keyed", "props"];
  await worker.control("commit", 1000);
  assert.deepEqual(state.seen, [["keyed", "props"]]);
});

test("a write answered with an error after it committed is still reported", async () => {
  const { state, run } = await bench(["props"]);
  state.seen = [];
  await assert.rejects(run("INSERT INTO props(client) VALUES (hex(zeroblob(5000))) RETURNING client", false, 100));
  assert.deepEqual(state.seen, [["props"]]);
});

test("nothing watched, or no longer: nothing is reported, whatever is written", async () => {
  const { state, reported } = await bench(undefined);
  assert.deepEqual(await reported("DELETE FROM props"), []);
  state.watch = ["props"];
  assert.deepEqual(await reported("INSERT INTO props(client) VALUES ('c')"), ["props"]);
  state.watch = undefined;
  assert.deepEqual(await reported("INSERT INTO props(client) VALUES ('d')"), []);
});

test("an executor killed on its deadline says so, and the next one detects again", async () => {
  const { worker, state, reported } = await bench(["props"]);
  await assert.rejects(
    worker.exec({ sql: "SELECT max(i) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n)", binds: {}, useTx: false, mode: "single", includeMetadata: false, maxResponseBytes: 1e6 }, 200),
  );
  assert.equal(state.gone, 1);
  assert.deepEqual(await reported("DELETE FROM props WHERE id = 1"), ["props"]);
});
