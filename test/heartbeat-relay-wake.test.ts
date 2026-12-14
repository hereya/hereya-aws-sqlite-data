// The relay handler with Telegram optional (2026-12-14). The AWS SDK is provided
// by the Lambda runtime and is not a dependency here, so it is faked at the
// module loader: these tests pin the CONTROL FLOW — Telegram skipped without its
// inputs, wake still attempted and still fatal on failure, an SSM error no
// longer suppressing the wake.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRequire } from "node:module";
import Module from "node:module";

const require_ = createRequire(import.meta.url);
const ENV_KEYS = ["TELEGRAM_TOKEN_PARAM", "TELEGRAM_CHAT_ID", "CONNECTOR_FUNCTION_NAME"];
const RELAY_DIR = require_.resolve("../lib/heartbeat-relay/index.js").replace(/index\.js$/, "");
const realLoad = (Module as any)._load;
const realFetch = globalThis.fetch;

function load(opts: { env: Record<string, string>; ssmFails?: boolean; invoke?: () => Promise<unknown> }) {
  const calls = { ssm: 0, invoke: 0, fetch: 0, envelopes: [] as any[] };
  const fakes: Record<string, unknown> = {
    "@aws-sdk/client-ssm": {
      SSMClient: class {
        async send() {
          calls.ssm++;
          if (opts.ssmFails) throw new Error("ssm down");
          return { Parameter: { Value: "bot-token" } };
        }
      },
      GetParameterCommand: class {
        input: unknown;
        constructor(input: unknown) {
          this.input = input;
        }
      },
    },
    "@aws-sdk/client-lambda": {
      LambdaClient: class {
        async send(cmd: any) {
          calls.invoke++;
          calls.envelopes.push(JSON.parse(Buffer.from(cmd.input.Payload).toString()));
          if (opts.invoke) return opts.invoke();
          return { StatusCode: 200, Payload: new TextEncoder().encode('{"ok":true}') };
        }
      },
      InvokeCommand: class {
        input: unknown;
        constructor(input: unknown) {
          this.input = input;
        }
      },
    },
  };
  (Module as any)._load = function (request: string, ...rest: unknown[]) {
    if (request in fakes) return fakes[request];
    return realLoad.call(this, request, ...rest);
  };
  for (const k of Object.keys(require_.cache)) if (k.startsWith(RELAY_DIR)) delete require_.cache[k];
  globalThis.fetch = (async () => {
    calls.fetch++;
    return { ok: true, status: 200, text: async () => "" };
  }) as any;
  for (const k of ENV_KEYS) process.env[k] = opts.env[k] ?? "";
  const { handler } = require_("../lib/heartbeat-relay/index.js");
  return { handler, calls };
}

afterEach(() => {
  (Module as any)._load = realLoad;
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) delete process.env[k];
});

const EVENT = {
  Records: [
    {
      Sns: {
        Message: JSON.stringify({
          AlarmName: "p-00000000-0000-0000-0000-000000000000-heartbeat",
          NewStateValue: "ALARM",
          OldStateValue: "OK",
          StateChangeTime: "2026-12-14T10:00:00.000+0000",
        }),
      },
    },
  ],
};
const ARN = "arn:aws:lambda:eu-west-1:111111111111:function:test-connector-fn";

test("wake only: no SSM, no Telegram, the connector gets the tenant-free envelope", async () => {
  const { handler, calls } = load({ env: { CONNECTOR_FUNCTION_NAME: ARN } });
  assert.deepEqual(await handler(EVENT), { ok: true });
  assert.equal(calls.ssm, 0);
  assert.equal(calls.fetch, 0);
  assert.equal(calls.invoke, 1);
  const env = calls.envelopes[0];
  assert.deepEqual(Object.keys(env).sort(), ["__dilaya", "alarmName", "at", "state"]);
  assert.equal(env.__dilaya, "alarm");
  assert.equal(env.state, "ALARM");
  // What the connector accepts (src/alarm-ingest/envelope.ts): p-… or dilaya-…, ≤ 122 chars.
  assert.match(env.alarmName, /^(?:p|dilaya)-[A-Za-z0-9-]{1,120}$/);
});

test("wake only: a connector failure still fails the invocation", async () => {
  const { handler } = load({
    env: { CONNECTOR_FUNCTION_NAME: ARN },
    invoke: async () => ({ StatusCode: 200, FunctionError: "Unhandled", Payload: new TextEncoder().encode("{}") }),
  });
  await assert.rejects(handler(EVENT), /agent wake/);
});

test("Telegram only: unchanged — sent, no wake", async () => {
  const { handler, calls } = load({ env: { TELEGRAM_TOKEN_PARAM: "/x/token", TELEGRAM_CHAT_ID: "1" } });
  assert.deepEqual(await handler(EVENT), { ok: true });
  assert.deepEqual([calls.ssm, calls.fetch, calls.invoke], [1, 1, 0]);
});

test("both, SSM down: the wake still runs, the run still fails", async () => {
  const { handler, calls } = load({
    env: { TELEGRAM_TOKEN_PARAM: "/x/token", TELEGRAM_CHAT_ID: "1", CONNECTOR_FUNCTION_NAME: ARN },
    ssmFails: true,
  });
  await assert.rejects(handler(EVENT), /ssm down/);
  assert.equal(calls.invoke, 1);
  assert.equal(calls.fetch, 0);
});
