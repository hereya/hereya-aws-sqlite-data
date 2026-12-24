// The VM's size is a parameter, and changing nothing must change nothing: the
// launch template decides whether production's databases are rolled.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { HereyaAwsSqliteDataStack } from "../../lib/hereya-aws-sqlite-data-stack.ts";

const KEYS = ["dbInstanceType", "instanceType", "fallbackInstanceType", "memoryHeadroomBytes", "vmCount"];
afterEach(() => KEYS.forEach((k) => delete process.env[k]));

function synth(env: Record<string, string>) {
  Object.assign(process.env, env);
  const t = Template.fromStack(
    new HereyaAwsSqliteDataStack(new cdk.App(), "TestStackVmSize", { env: { account: "111111111111", region: "eu-west-1" } }),
  );
  const all = (type: string) => Object.values(t.findResources(type)).map((r) => r.Properties);
  return {
    templates: all("AWS::EC2::LaunchTemplate").map((p) => p.LaunchTemplateData.InstanceType),
    overrides: all("AWS::AutoScaling::AutoScalingGroup").map((p) =>
      p.MixedInstancesPolicy.LaunchTemplate.Overrides.map((o: { InstanceType: string }) => o.InstanceType)),
    memory: all("AWS::CloudWatch::Alarm").filter((p) => p.MetricName === "MemoryAvailableBytes").map((p) => p.Threshold),
  };
}

test("default: the sizes production already runs, alarm at 70 % of the memory", () => {
  const s = synth({});
  assert.deepEqual(s.templates, ["t4g.micro"]);
  assert.deepEqual(s.overrides, [["t4g.micro", "t4g.small"]]);
  assert.deepEqual(s.memory, [289910292]);
});

test("dbInstanceType moves every cell, the fallback and the alarm together", () => {
  const s = synth({ dbInstanceType: "t4g.medium", vmCount: "2" });
  assert.deepEqual(s.templates, ["t4g.medium", "t4g.medium"]);
  assert.deepEqual(s.overrides, [["t4g.medium", "t4g.large"], ["t4g.medium", "t4g.large"]]);
  assert.deepEqual(s.memory, [1159641170, 1159641170]);
});

test("the historical name still works, dbInstanceType wins over it", () => {
  assert.deepEqual(synth({ instanceType: "t4g.small" }).templates, ["t4g.small"]);
  assert.deepEqual(synth({ instanceType: "t4g.small", dbInstanceType: "t4g.large" }).templates, ["t4g.large"]);
});

test("an explicit threshold wins", () => {
  assert.deepEqual(synth({ memoryHeadroomBytes: "157286400" }).memory, [157286400]);
});

test("refused at synth, before any VM is touched", () => {
  assert.throws(() => synth({ dbInstanceType: "t3.medium" }), /invalid dbInstanceType/);
  assert.throws(() => synth({ dbInstanceType: "t4g.medium", fallbackInstanceType: "t4g.small" }), /smaller than the VM/);
});
