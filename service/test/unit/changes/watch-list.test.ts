// The list rides on reads the registry already makes, and a stale read or an
// emptied cache can never lose it (changes/watch-list.ts, registry.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { PlacedRegistry } from "../../../src/placement.ts";
import { DdbRegistry } from "../../../src/registry.ts";

interface Fake {
  row: Record<string, unknown>;
  scan: Record<string, unknown>[];
}

function setup(fake: Fake) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    send: async (c: { input: Record<string, unknown> }) => {
      sent.push({ name: c.constructor.name, input: c.input });
      return c.constructor.name === "ScanCommand" ? { Items: fake.scan } : { Item: fake.row };
    },
  };
  const registry = new DdbRegistry({ tableName: "t", region: "eu-west-1", cacheMs: 30_000, client: client as never });
  return { registry, sent };
}

const ACTIVE = { status: { S: "active" } };
const app = (id: string, more = {}) => ({ org_id: { S: "o" }, sk: { S: `app#${id}` }, ...more });
const OFF = { org_id: { S: "_watch" }, sk: { S: "switch" }, off: { BOOL: true } };

test("read with the status, in the same request; kept when the poll empties the cache", async () => {
  const { registry, sent } = setup({ row: { ...ACTIVE, watchedTables: { SS: ["props", "lines"] } }, scan: [] });
  await registry.lookup("o", "a");
  assert.equal(sent.length, 1);
  assert.deepEqual(registry.watch.tablesOf("o/a"), ["lines", "props"]);
  await registry.reload();
  assert.deepEqual(registry.watch.tablesOf("o/a"), ["lines", "props"], "a statement authorized before the poll still finds it");
});

test("an app without the attribute, or with a malformed one, is served and watches nothing", async () => {
  for (const watchedTables of [undefined, { S: "props" }, { SS: null }, { L: [{ N: "1" }, null] }, { SS: [""] }]) {
    const { registry } = setup({ row: { ...ACTIVE, watchedTables }, scan: [] });
    assert.equal(await registry.lookup("o", "a"), "active");
    assert.equal(registry.watch.tablesOf("o/a"), undefined);
  }
});

test("a scan fills what this machine does not know (boot), and never undoes a row read", async () => {
  const fake: Fake = { row: { ...ACTIVE, watchedTables: { SS: ["new"] } }, scan: [app("a", { watchedTables: { SS: ["old"] } }), app("b", { watchedTables: { SS: ["t"] } }), app("c")] };
  const { registry } = setup(fake);
  await registry.lookup("o", "a");
  assert.deepEqual((await registry.listActive()).map((r) => r.appId), ["a", "b", "c"]);
  assert.deepEqual(["a", "b", "c"].map((id) => registry.watch.tablesOf(`o/${id}`)), [["new"], ["t"], undefined]);
  fake.row = ACTIVE;
  await registry.reload();
  await registry.lookup("o", "a");
  assert.equal(registry.watch.tablesOf("o/a"), undefined, "the last automation of the app stopped");
});

test("the switch: off within one poll, never listed as an app, and back on = everything is re-read", async () => {
  const fake: Fake = { row: ACTIVE, scan: [app("a", { watchedTables: { SS: ["t"] } }), OFF] };
  const { registry, sent } = setup(fake);
  let resumed = 0;
  registry.watch.onResumed = () => void resumed++;
  assert.deepEqual(await registry.listActive(), [{ orgId: "o", appId: "a" }]);
  assert.equal(registry.watch.tablesOf("o/a"), undefined);
  fake.scan.pop();
  await registry.listActive();
  await registry.listActive();
  assert.deepEqual(registry.watch.tablesOf("o/a"), ["t"]);
  assert.equal(resumed, 1);
  assert.deepEqual(sent.map((s) => s.name), ["ScanCommand", "ScanCommand", "ScanCommand"], "no read of its own");
  // DynamoDB refuses a request that declares a placeholder it does not use, or uses one it does not declare.
  const { FilterExpression, ProjectionExpression, ...input } = sent[0]!.input;
  const used = new Set(`${FilterExpression} ${ProjectionExpression}`.match(/[:#]\w+/g));
  const declared = [...Object.keys(input.ExpressionAttributeNames!), ...Object.keys(input.ExpressionAttributeValues!)];
  assert.deepEqual([...used].sort(), declared.sort());
});

test("the registry a cell uses exposes the same list", () => {
  const { registry } = setup({ row: ACTIVE, scan: [] });
  assert.equal(new PlacedRegistry(registry, {} as never).watch, registry.watch);
});
