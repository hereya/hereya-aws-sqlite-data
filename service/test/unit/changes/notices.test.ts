// Grouping, retrying, and what a notice is made of (changes/notices.ts).
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mock, test } from "node:test";
import { ChangeNotices, type Notice, type SendBatch } from "../../../src/changes/notices.ts";

function setup(t: { after: (fn: () => void) => void }, send?: SendBatch, tables: Record<string, string[]> = {}) {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sent: Notice[] = [];
  const sizes: number[] = [];
  const state = { send: send ?? (async () => []) };
  const notices = new ChangeNotices({
    now: Date.now, // the mocked one
    tablesOf: (key) => tables[key],
    send: async (bodies) => {
      const failed = await state.send(bodies);
      sizes.push(bodies.length);
      sent.push(...bodies.filter((_, i) => !failed.includes(i)).map((b) => JSON.parse(b)));
      return failed;
    },
  });
  t.after(() => {
    notices.stop();
    mock.timers.reset();
  });
  /** Moves the clock second by second, letting each send settle. */
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      mock.timers.tick(1000);
      for (let k = 0; k < 10; k++) await Promise.resolve();
    }
  };
  return { notices, sent, sizes, state, pass };
}

test("one notice per app, 5 s after its last write", async (t) => {
  const { notices, sent, pass } = setup(t);
  notices.changed("o/a", ["props"]);
  await pass(3);
  notices.changed("o/a", ["lines"]);
  await pass(4);
  assert.deepEqual(sent, []);
  await pass(1);
  assert.deepEqual(sent, [{ v: 1, type: "tables-changed", orgId: "o", appId: "a", tables: ["lines", "props"] }]);
  assert.equal(notices.ageSeconds(), null);
  await pass(120);
  assert.equal(sent.length, 1);
});

test("a table written without a pause is announced every 30 s", async (t) => {
  const { notices, sent, pass } = setup(t);
  for (let s = 0; s < 61; s++) {
    notices.changed("o/a", ["props"]);
    await pass(1);
  }
  assert.equal(sent.length, 2);
});

test("a re-read names no table, wins over names, and is refused to an app that watches nothing", async (t) => {
  const { notices, sent, pass } = setup(t, undefined, { "o/a": ["props"] });
  notices.changed("o/a", ["props"]);
  notices.reread("o/a", "worker-gone");
  notices.reread("o/b", "started");
  await pass(6);
  assert.deepEqual(sent, [{ v: 1, type: "tables-changed", orgId: "o", appId: "a" }]);
});

test("a queue that is down: one entry is kept, older and older, and leaves when it is back", async (t) => {
  const { notices, sent, sizes, state, pass } = setup(t, async () => {
    throw new Error("AccessDenied");
  });
  notices.changed("o/a", ["props"]);
  await pass(400);
  assert.ok(sizes.length === 0 && sent.length === 0);
  assert.equal(notices.ageSeconds(), 400, "what the alarm watches");
  notices.changed("o/a", ["lines"]);
  state.send = async () => [];
  await pass(61);
  assert.deepEqual(sent.map((n) => n.tables), [["lines", "props"]]);
  assert.equal(notices.ageSeconds(), null);
});

test("a batch half refused: only the refused half is sent again", async (t) => {
  let refused = [1];
  const { notices, sent, pass } = setup(t, async () => refused);
  notices.changed("o/a", ["t"]);
  notices.changed("o/b", ["t"]);
  await pass(5);
  refused = [];
  await pass(6);
  assert.deepEqual(sent.map((n) => n.appId), ["a", "b"]);
});

test("an app whose notice keeps failing delays no other: a new one leaves after its 5 s", async (t) => {
  const { notices, sent, state, pass } = setup(t, async () => [0]);
  notices.changed("o/a", ["t"]);
  await pass(45); // three failures: the next try is far away
  state.send = async () => [];
  notices.changed("o/b", ["t"]);
  await pass(5);
  assert.deepEqual(sent.map((n) => n.appId), ["b"]);
  await pass(60);
  assert.deepEqual(sent.map((n) => n.appId), ["b", "a"]);
});

test("the wall clock steps back an hour: notices still leave, and their age still shows", async (t) => {
  const real = Date.now;
  let stepMs = 0;
  Date.now = () => real() + stepMs; // in place BEFORE the instance takes its clock
  t.after(() => void (Date.now = real));
  let sent = 0;
  let up = false;
  const notices = new ChangeNotices({
    tablesOf: () => undefined,
    quietMs: 100,
    maxWaitMs: 5_000,
    send: async (bodies) => (up ? ((sent += bodies.length), []) : bodies.map((_, i) => i)),
  });
  t.after(() => notices.stop());
  notices.changed("o/a", ["t"]);
  await sleep(20);
  stepMs = -3_600_000;
  await sleep(1_500);
  assert.ok(notices.ageSeconds()! >= 1, "the alarm must see it");
  up = true;
  notices.changed("o/b", ["t"]);
  await sleep(400);
  assert.equal(sent, 1, "held by a timer armed an hour ahead");
});

test("twenty-five apps leave ten at a time; a write during a send gets its own notice", async (t) => {
  const { notices, sent, sizes, state, pass } = setup(t);
  let wrote = false;
  state.send = async () => {
    if (!wrote) notices.changed("o/0", ["t"]);
    wrote = true;
    return [];
  };
  for (let i = 0; i < 25; i++) notices.changed(`o/${i}`, ["t"]);
  await pass(12);
  assert.deepEqual(sizes, [10, 10, 5, 1]);
  assert.equal(sent.filter((n) => n.appId === "0").length, 2);
});

test("past a hundred names, the notice says to re-read the app", async (t) => {
  const { notices, sent, pass } = setup(t);
  notices.changed("o/a", Array.from({ length: 101 }, (_, i) => `t${i}`));
  await pass(5);
  assert.equal(sent[0]!.tables, undefined);
});
