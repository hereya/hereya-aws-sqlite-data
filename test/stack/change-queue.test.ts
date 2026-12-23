// The change notices' half of the stack (lib/stack/change-queue.ts): the queue
// and its set-aside twin, the grant whose absence nothing else would show, the
// wire to the service, the engine's own grant, and the alarms on a notice that waits.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { Template } from "aws-cdk-lib/assertions";
import { buildTemplate } from "./helpers.ts";

let template: Template;

before(() => {
  template = buildTemplate();
});

test("names a consumer can derive from the stack; five failures set a notice aside", () => {
  const queues = template.findResources("AWS::SQS::Queue");
  assert.equal(Object.keys(queues).length, 2);
  template.hasResourceProperties("AWS::SQS::Queue", { QueueName: "TestStack-changes-dlq", MessageRetentionPeriod: 1_209_600, SqsManagedSseEnabled: true });
  const main = Object.values(queues).find((q) => q.Properties.QueueName === "TestStack-changes")!.Properties;
  assert.equal(main.RedrivePolicy.maxReceiveCount, 5);
  assert.ok(JSON.stringify(main.RedrivePolicy.deadLetterTargetArn).includes("ChangeQueueSetAside"));
  assert.equal(main.VisibilityTimeout, 360);
  assert.equal(main.FifoQueue, undefined);
});

test("the instance may SEND to that queue, and nothing else", () => {
  const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
    (p) => p.Properties.PolicyDocument.Statement as Array<{ Sid?: string; Action: unknown; Resource: unknown }>,
  );
  const sqs = statements.filter((s) => JSON.stringify(s.Action).includes("sqs:"));
  assert.deepEqual(sqs.map((s) => [s.Sid, s.Action]), [["ChangeNotices", "sqs:SendMessage"]]);
  assert.match(JSON.stringify(sqs[0]!.Resource), /^\{"Fn::GetAtt":\["ChangeQueue[0-9A-F]+","Arn"\]\}$/);
});

test("every cell is told where the queue is", () => {
  for (const lt of Object.values(template.findResources("AWS::EC2::LaunchTemplate"))) {
    assert.match(JSON.stringify(lt.Properties.LaunchTemplateData.UserData), /CHANGE_QUEUE_URL=",\{"Ref":"ChangeQueue[0-9A-F]+"\}/);
  }
});

test("the engine consumes the queue, posts dated wake-ups in it, and can replay what was set aside", () => {
  const raw = JSON.stringify(template.findOutputs("iamPolicySqliteChangeQueue").iamPolicySqliteChangeQueue?.Value);
  for (const action of ["ReceiveMessage", "DeleteMessage", "GetQueueAttributes", "SendMessage", "StartMessageMoveTask"]) {
    assert.ok(raw.includes(`sqs:${action}`), action);
  }
  assert.ok(!raw.includes("sqs:*") && !raw.includes('\\"*\\"'), "scoped to the two queues");
});

test("a notice that waits is alarmed on in the three places it can wait", () => {
  const alarms = Object.values(template.findResources("AWS::CloudWatch::Alarm")).map((a) => a.Properties);
  const byName = (name: string) => alarms.find((a) => a.AlarmName === `TestStack-${name}`);
  const expected: Array<[string, string, number]> = [
    ["change-notice-age", "ChangeNoticeAgeSeconds", 300],
    ["change-queue-age", "ApproximateAgeOfOldestMessage", 900],
    ["change-set-aside", "ApproximateNumberOfMessagesVisible", 1],
  ];
  for (const [name, metric, threshold] of expected) {
    const alarm = byName(name);
    assert.ok(alarm, name);
    assert.deepEqual([alarm.MetricName, alarm.Threshold, alarm.TreatMissingData], [metric, threshold, "notBreaching"]);
  }
  assert.deepEqual(byName("change-notice-age")!.Dimensions, [{ Name: "stack", Value: "TestStack" }], "the series the origin cell publishes");
});
