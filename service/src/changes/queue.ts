// The one place that talks to SQS. The SDK client is loaded at the FIRST notice:
// a machine where nothing is watched never loads it.
import type { SQSClient } from "@aws-sdk/client-sqs";
import type { SendBatch } from "./notices.ts";

const SEND_TIMEOUT_MS = 10_000;

export function createQueueSender(opts: { queueUrl: string; region: string }): SendBatch {
  let client: SQSClient | null = null;
  return async (bodies) => {
    const { SQSClient, SendMessageBatchCommand } = await import("@aws-sdk/client-sqs");
    client ??= new SQSClient({ region: opts.region, maxAttempts: 2 });
    const res = await client.send(
      new SendMessageBatchCommand({
        QueueUrl: opts.queueUrl,
        Entries: bodies.map((MessageBody, i) => ({ Id: String(i), MessageBody })),
      }),
      // A send that hangs must fail: the notices are kept, and the alarm counts their age.
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
    return (res.Failed ?? []).map((f) => Number(f.Id));
  };
}
