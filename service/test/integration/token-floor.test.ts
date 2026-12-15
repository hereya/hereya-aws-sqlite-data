// A backend's static token that was replaced by a newer one is refused; the connector's short ones never are.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { DdbRegistry, type Registry } from "../../src/registry.ts";
import { call, startTestService } from "../helpers.ts";

const SECRET = "cap-secret-under-test";
const A1 = { org_id: "org-a", app_id: "app-1" };
const A2 = { org_id: "org-a", app_id: "app-2" };
const YEARS = 10 * 365 * 24 * 3600;
const now = Math.floor(Date.now() / 1000);

function header(pair: typeof A1, exp: number): Record<string, string> {
  const payload = Buffer.from(JSON.stringify({ o: pair.org_id, a: pair.app_id, e: exp })).toString("base64url");
  return { "x-dilaya-capability": `v1.${payload}.${createHmac("sha256", SECRET).update(`v1.${payload}`).digest("base64url")}` };
}

test("below the app's floor a static token is refused on every gated route; at it, above it, a short one and another app's are served", async () => {
  const floor = now + YEARS;
  const svc = await startTestService({ capabilitySecret: SECRET }, {
    wrapRegistry: (inner: Registry) => ({
      lookup: (o, a) => inner.lookup(o, a), listActive: () => inner.listActive(), reload: () => inner.reload(),
      tokenFloor: async (_o, a) => (a === A1.app_id ? floor : 0),
    }),
  });
  try {
    const query = async (pair: typeof A1, exp: number) => (await call(svc.baseUrl, "/query", { ...pair, sql: "SELECT 1" }, header(pair, exp)));
    const refused = await query(A1, floor - 1);
    assert.deepEqual([refused.status, refused.body.error.code], [403, "CAPABILITY_DENIED"]);
    assert.equal((await call(svc.baseUrl, "/tx/begin", A1, header(A1, floor - 1))).status, 403);
    assert.equal((await fetch(`${svc.baseUrl}/stats?org_id=org-a&app_id=app-1`, { headers: header(A1, floor - 1) })).status, 403);
    assert.equal((await query(A1, floor)).status, 200);
    assert.equal((await query(A1, floor + 60)).status, 200);
    assert.equal((await query(A1, now + 300)).status, 200);
    assert.equal((await query(A2, floor - 1)).status, 200);
  } finally {
    await svc.close();
  }
});

test("the floor is read with the status: one request for both, none = 0, an unreachable registry denies", async () => {
  const sent: unknown[] = [];
  let item: Record<string, unknown> = { status: { S: "active" }, capMinExp: { N: "42" } };
  const client = { send: async (c: { input: unknown }) => (sent.push(c.input), { Item: item }) };
  const make = () => new DdbRegistry({ tableName: "t", region: "eu-west-1", cacheMs: 1_000, client: client as never });
  const first = make();
  assert.deepEqual([await first.tokenFloor("o", "a"), await first.lookup("o", "a"), sent.length], [42, "active", 1]);
  item = { status: { S: "active" } };
  assert.equal(await make().tokenFloor("o", "a"), 0);
  client.send = async () => { throw new Error("down"); };
  await assert.rejects(make().tokenFloor("o", "a"), /registry lookup failed/);
});
