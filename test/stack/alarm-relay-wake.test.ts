// The alarm relay's two halves (2026-12-14): Telegram and the ops-agent wake.
// Alarms move from Telegram to the Dilaya console — the connector writes every
// envelope it is invoked with into the ops app's thread — and Telegram is cut by
// unsetting its pair. Until 0.1.70 this stack's topic was relayed to Telegram
// ONLY: cutting it would have left every VM alarm with no subscriber at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Template } from "aws-cdk-lib/assertions";
import { buildTemplate } from "./helpers.ts";

const TELEGRAM = { telegramBotTokenParam: "/dilaya/test/telegram-token", telegramChatId: "12345" };
// A placeholder ARN — never a real account or function.
const WAKE = { alarmConnectorFunctionArn: "arn:aws:lambda:eu-west-1:111111111111:function:test-connector-fn" };
const KEYS = ["telegramBotTokenParam", "telegramChatId", "alarmConnectorFunctionArn"];

function synthWith(env: Record<string, string>): Template {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return buildTemplate();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function relay(t: Template): { env: Record<string, string>; actions: string[] } {
  const fns = Object.entries(t.findResources("AWS::Lambda::Function")).filter(([k]) => k.startsWith("HeartbeatRelay"));
  assert.equal(fns.length, 1, "exactly one relay");
  const fn = fns[0]![1];
  const roleId = fn.Properties.Role["Fn::GetAtt"][0];
  const actions = Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p: any) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .flatMap((st: any) => [].concat(st.Action));
  return { env: fn.Properties.Environment.Variables, actions };
}

test("wake only: relay subscribed, invokes exactly the given ARN, reads no SSM", () => {
  const t = synthWith(WAKE);
  t.resourceCountIs("AWS::SNS::Subscription", 1);
  const r = relay(t);
  assert.equal(r.env.CONNECTOR_FUNCTION_NAME, WAKE.alarmConnectorFunctionArn);
  assert.equal(r.env.TELEGRAM_TOKEN_PARAM, "");
  assert.equal(r.env.TELEGRAM_CHAT_ID, "");
  assert.ok(r.actions.includes("lambda:InvokeFunction"));
  assert.ok(!r.actions.some((a) => a.startsWith("ssm:")), "no token to read, no SSM right");
  t.hasResourceProperties("AWS::IAM::Policy", {
    PolicyDocument: { Statement: [{ Action: "lambda:InvokeFunction", Effect: "Allow", Resource: WAKE.alarmConnectorFunctionArn }] },
  });
  // Every alarm still speaks — through the topic the relay now listens on.
  for (const alarm of Object.values(t.findResources("AWS::CloudWatch::Alarm"))) {
    assert.ok((alarm.Properties.AlarmActions ?? []).length >= 1);
  }
});

test("Telegram only: unchanged — SSM read, no wake, no invoke right", () => {
  const r = relay(synthWith(TELEGRAM));
  assert.equal(r.env.TELEGRAM_TOKEN_PARAM, TELEGRAM.telegramBotTokenParam);
  assert.equal(r.env.CONNECTOR_FUNCTION_NAME, "");
  assert.ok(r.actions.includes("ssm:GetParameter"));
  assert.ok(!r.actions.includes("lambda:InvokeFunction"));
});

test("both: one relay, both rights", () => {
  const t = synthWith({ ...TELEGRAM, ...WAKE });
  t.resourceCountIs("AWS::SNS::Subscription", 1);
  const r = relay(t);
  assert.equal(r.env.TELEGRAM_CHAT_ID, TELEGRAM.telegramChatId);
  assert.equal(r.env.CONNECTOR_FUNCTION_NAME, WAKE.alarmConnectorFunctionArn);
  assert.ok(r.actions.includes("ssm:GetParameter"));
  assert.ok(r.actions.includes("lambda:InvokeFunction"));
});

test("neither (or half a Telegram pair): no relay, no subscriber", () => {
  for (const env of [{}, { telegramChatId: "12345" }] as Record<string, string>[]) {
    const t = synthWith(env);
    const relays = Object.keys(t.findResources("AWS::Lambda::Function")).filter((k) => k.startsWith("HeartbeatRelay"));
    assert.equal(relays.length, 0);
    t.resourceCountIs("AWS::SNS::Subscription", 0);
  }
});

test("a function NAME (not an ARN) fails the synth instead of deploying a dead wake", () => {
  assert.throws(() => synthWith({ alarmConnectorFunctionArn: "test-connector-fn" }), /alarmConnectorFunctionArn/);
  assert.throws(() => synthWith({ alarmConnectorFunctionArn: `${WAKE.alarmConnectorFunctionArn}:live` }), /alarmConnectorFunctionArn/);
});
