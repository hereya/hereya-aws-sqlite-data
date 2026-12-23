// The detector against a bare connection: what it installs, and what happens
// when it breaks — the statement must go through, always.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ChangeDetector } from "../../../src/changes/detector.ts";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE props(id INTEGER PRIMARY KEY, a); CREATE TABLE other(a)");
  const installs: boolean[] = [];
  const real = db.setAuthorizer.bind(db);
  db.setAuthorizer = (cb) => {
    installs.push(cb !== null);
    real(cb);
  };
  const detector = new ChangeDetector();
  const run = (sql: string, watch?: string[]) => {
    detector.before(db, watch);
    db.exec(sql);
    return detector.after();
  };
  const count = () => Number((db.prepare("SELECT count(*) AS c FROM props").get() as { c: number }).c);
  return { db, detector, installs, run, count };
}

test("nothing watched: nothing installed, not one statement prepared", () => {
  const { db, installs, run } = setup();
  let prepared = 0;
  const real = db.prepare.bind(db);
  db.prepare = (...args) => (prepared++, real(...args));
  for (let i = 0; i < 5; i++) assert.equal(run("INSERT INTO props(a) VALUES (1)"), undefined);
  assert.deepEqual([installs, prepared], [[], 0]);
});

test("installed once, whatever the number of statements; removed with the last watched table", () => {
  const { installs, run } = setup();
  assert.deepEqual(run("INSERT INTO props(a) VALUES (1)", ["props"]), ["props"]);
  assert.deepEqual(run("INSERT INTO props(a) VALUES (1)", ["props"]), ["props"]);
  assert.equal(run("INSERT INTO props(a) VALUES (1)", ["other"]), undefined);
  assert.deepEqual(installs, [true]);
  assert.equal(run("INSERT INTO props(a) VALUES (1)", undefined), undefined);
  assert.deepEqual(installs, [true, false]);
});

test("a callback that throws refuses NOTHING, and reports every watched table", () => {
  const { detector, run, count } = setup();
  run("INSERT INTO props(a) VALUES (1)", ["other", "props"]);
  const inner = detector as unknown as { note: () => void };
  inner.note = () => {
    throw new Error("broken detection");
  };
  assert.deepEqual(run("INSERT INTO props(a) VALUES (2)", ["other", "props"])?.sort(), ["other", "props"]);
  assert.equal(count(), 2);
});

test("an installation that throws refuses nothing either", () => {
  const { db, run, count } = setup();
  db.setAuthorizer = () => {
    throw new Error("no authorizer");
  };
  assert.deepEqual(run("INSERT INTO props(a) VALUES (1)", ["props"]), ["props"]);
  assert.equal(count(), 1);
});

test("broken inside a transaction: silent until its end, then everything", () => {
  const { detector, run } = setup();
  run("BEGIN", ["props"]);
  (detector as unknown as { note: () => void }).note = () => {
    throw new Error("broken detection");
  };
  assert.equal(run("INSERT INTO other VALUES (1)", ["props"]), undefined);
  assert.deepEqual(run("COMMIT", ["props"]), ["props"]);
});

test("a list that is not a list of names breaks no statement", () => {
  const { run, count } = setup();
  run("INSERT INTO props(a) VALUES (1)", [null as unknown as string]);
  assert.equal(count(), 1);
});
