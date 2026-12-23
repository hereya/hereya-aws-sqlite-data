import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { StackContext } from "./context.ts";

/** A consumer's timeout must stay at or under this (Lambda refuses the mapping otherwise). */
export const VISIBILITY_MINUTES = 6;
/** Failed this many times, a notice is set aside in the second queue, and alarmed on. */
export const MAX_RECEIVES = 5;
/** Longer than any notice waits: 30 s of grouping at most, then a send. */
export const NOTICE_AGE_ALARM_SECONDS = 300;

/**
 * Names derived from the stack, not exported: an output becomes one more env var
 * on the connector's Lambda, whose 4 KB is nearly spent (cf. refusal-log.ts).
 */
export function changeQueueNames(stackName: string): { queue: string; setAside: string } {
  return { queue: `${stackName}-changes`, setAside: `${stackName}-changes-dlq` };
}

/**
 * Where a cell says "in this app, these watched tables changed"
 * (service/src/changes/), and where the automations engine reads it. Standard
 * queues: order and duplicates do not matter, the engine re-reads the app.
 *
 * Idle, they cost nothing: an unwatched fleet sends no message.
 */
export function createChangeQueue(stack: cdk.Stack, ctx: StackContext): void {
  const names = changeQueueNames(stack.stackName);
  const common = {
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    retentionPeriod: cdk.Duration.days(14),
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  };
  const setAside = new sqs.Queue(stack, "ChangeQueueSetAside", { ...common, queueName: names.setAside });
  const queue = new sqs.Queue(stack, "ChangeQueue", {
    ...common,
    queueName: names.queue,
    visibilityTimeout: cdk.Duration.minutes(VISIBILITY_MINUTES),
    deadLetterQueue: { queue: setAside, maxReceiveCount: MAX_RECEIVES },
  });
  ctx.changeQueue = queue;
  ctx.changeQueueSetAside = setAside;

  // The cells only SEND. ⚠️ Forgotten, this grant fails nothing visible: writes
  // go on and notices pile up in memory. The age alarm below is what says so.
  ctx.role.addToPolicy(
    new iam.PolicyStatement({ sid: "ChangeNotices", actions: ["sqs:SendMessage"], resources: [queue.queueArn] }),
  );
  // The engine's side, attached to the connector's role like every `iamPolicy*`
  // output: consume, post a dated wake-up in the same queue, and replay what
  // was set aside once the fault is repaired.
  new cdk.CfnOutput(stack, "iamPolicySqliteChangeQueue", {
    value: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: [
            "sqs:SendMessage",
            "sqs:ReceiveMessage",
            "sqs:DeleteMessage",
            "sqs:ChangeMessageVisibility",
            "sqs:GetQueueAttributes",
          ],
          Resource: [queue.queueArn],
        },
        {
          Effect: "Allow",
          Action: ["sqs:StartMessageMoveTask", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"],
          Resource: [setAside.queueArn],
        },
      ],
    }),
  });
}

/**
 * A notice that waits too long, wherever it waits: in a cell's memory (queue
 * down, permission missing), in the queue (engine stopped), or set aside after
 * MAX_RECEIVES failures. None breaches on missing data: no notice, no datapoint.
 */
export function createChangeAlarms(stack: cdk.Stack, ctx: StackContext): void {
  const action = new cwActions.SnsAction(ctx.alertTopic);
  const alarms = ["0", ...ctx.extraCells.map((c) => c.cellId)].map((cellId) => {
    // The origin keeps the bare `{stack}` series (service/src/metric-dimensions.ts).
    const origin = cellId === "0";
    return new cloudwatch.Alarm(stack, `ChangeNoticeAgeAlarm${origin ? "" : `Cell${cellId}`}`, {
      alarmName: `${stack.stackName}${origin ? "" : `-cell${cellId}`}-change-notice-age`,
      alarmDescription: `Dilaya SQLite Data API cell ${cellId}: a change notice has waited over ${NOTICE_AGE_ALARM_SECONDS} s to be queued (queue unreachable, or sqs:SendMessage missing on the instance role). Writes are not affected; automations are late.`,
      metric: new cloudwatch.Metric({
        namespace: "Dilaya/SqliteData",
        metricName: "ChangeNoticeAgeSeconds",
        dimensionsMap: origin ? { stack: stack.stackName } : { stack: stack.stackName, cell: cellId },
        statistic: "Maximum",
        period: cdk.Duration.minutes(1),
      }),
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      threshold: NOTICE_AGE_ALARM_SECONDS,
      evaluationPeriods: 5,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  });
  alarms.push(
    new cloudwatch.Alarm(stack, "ChangeQueueAgeAlarm", {
      alarmName: `${stack.stackName}-change-queue-age`,
      alarmDescription: "Dilaya SQLite Data API: a change notice has been in the queue for over 15 min — the automations engine is not consuming it.",
      metric: ctx.changeQueue.metricApproximateAgeOfOldestMessage({ statistic: "Maximum", period: cdk.Duration.minutes(5) }),
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      threshold: 15 * 60,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }),
    new cloudwatch.Alarm(stack, "ChangeSetAsideAlarm", {
      alarmName: `${stack.stackName}-change-set-aside`,
      alarmDescription: `Dilaya SQLite Data API: the automations engine failed ${MAX_RECEIVES} times on at least one change notice; it is set aside. Repair, then replay the second queue.`,
      metric: ctx.changeQueueSetAside.metricApproximateNumberOfMessagesVisible({ statistic: "Maximum", period: cdk.Duration.minutes(5) }),
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      threshold: 1,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }),
  );
  for (const alarm of alarms) {
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
  }
}
