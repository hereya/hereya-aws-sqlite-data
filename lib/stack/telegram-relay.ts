import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as snsSubs from "aws-cdk-lib/aws-sns-subscriptions";
import { join } from "node:path";
import type { StackContext } from "./context.ts";
import { input } from "./inputs.ts";

// A Lambda function ARN, unqualified (no version/alias): what the invoke grant is scoped to.
const FUNCTION_ARN_RE = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]{1,140}$/;

// The relay of this stack's alarm topic. Two independent halves, each wired only
// when its inputs are provided; the alarms exist regardless (visible in
// CloudWatch, other subscribers possible):
//   - Telegram: telegramBotTokenParam + telegramChatId (both, or the half is off);
//   - the ops agent's wake: alarmConnectorFunctionArn — the connector Lambda the
//     relay invokes with the same envelope as the connector package's own relay;
//     the connector writes it into the ops app's console thread.
// Since 2026-12-14 the wake alone builds the relay: alarms move from Telegram to
// the console, and Telegram is cut by unsetting its pair.
export function createTelegramRelay(stack: cdk.Stack, ctx: StackContext): void {
  const telegramTokenParam = input("telegramBotTokenParam", "");
  const telegramChatId = input("telegramChatId", "");
  const connectorFunctionArn = input("alarmConnectorFunctionArn", "").trim();
  const telegramOn = telegramTokenParam !== "" && telegramChatId !== "";
  const wakeOn = connectorFunctionArn !== "";
  // Fail the synth, never deploy a wake that can only ever fail: a name (not an
  // ARN) would leave the grant pointing nowhere, and the relay erroring on every
  // alarm is the silence this relay exists to prevent.
  if (wakeOn && !FUNCTION_ARN_RE.test(connectorFunctionArn)) {
    throw new Error(`invalid alarmConnectorFunctionArn: expected an unqualified Lambda function ARN, got "${connectorFunctionArn}"`);
  }
  if (!telegramOn && !wakeOn) return;

  // Logical id unchanged: an existing relay is updated in place, not replaced.
  const relay = new lambda.Function(stack, "HeartbeatRelay", {
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    handler: "index.handler",
    code: lambda.Code.fromAsset(join(ctx.repoRoot, "lib", "heartbeat-relay")),
    timeout: cdk.Duration.seconds(30),
    // 256, not 128: on nodejs24.x the sibling AlarmRelay peaked at 122 MB of 128 — an OOM here
    // drops the alert silently, since this relay IS the alert path (t_relay_mem_node24).
    memorySize: 256,
    environment: {
      // Empty → index.js skips the Telegram half (no SSM read, no throw).
      TELEGRAM_TOKEN_PARAM: telegramOn ? telegramTokenParam : "",
      TELEGRAM_CHAT_ID: telegramOn ? telegramChatId : "",
      // Empty → wake.js does nothing. An ARN is a valid Invoke FunctionName.
      CONNECTOR_FUNCTION_NAME: wakeOn ? connectorFunctionArn : "",
    },
  });
  if (telegramOn) {
    relay.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          cdk.Arn.format(
            { service: "ssm", resource: "parameter", resourceName: telegramTokenParam.replace(/^\//, "") },
            stack,
          ),
        ],
      }),
    );
  }
  if (wakeOn) {
    // One way, one function: the envelope names no tenant, the connector holds
    // the destination in its own configuration.
    relay.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [connectorFunctionArn] }),
    );
  }
  ctx.alertTopic.addSubscription(new snsSubs.LambdaSubscription(relay));
}
