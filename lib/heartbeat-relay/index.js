// SNS → relay for this stack's alarms: Telegram and/or the ops-agent wake
// (each half optional). Plain committed JS (same convention as other registry
// packages' inline Lambdas). The bot token stays
// in an SSM SecureString; only its NAME is configuration.
//
// "This stack's alarms", not "the heartbeat": the topic also carries the
// registry table's DynamoDB alarms since 2026-08-12, which is why the wording
// lives in format.js and the birth-OK guard in announce.js.
const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
const { tokenFrom } = require("./token.js");
const { shouldAnnounce } = require("./announce.js");
const { formatMessage } = require("./format.js");
const { wakeAgent } = require("./wake.js");

const ssm = new SSMClient({});
let cachedToken = null;

async function botToken() {
  if (cachedToken) return cachedToken;
  const res = await ssm.send(
    new GetParameterCommand({ Name: process.env.TELEGRAM_TOKEN_PARAM, WithDecryption: true }),
  );
  cachedToken = tokenFrom(res.Parameter.Value);
  return cachedToken;
}

// Telegram is OPTIONAL since 2026-12-14: this stack's alarms now reach the ops
// app's console thread through the wake (wake.js → the connector), and Telegram
// is being cut by unsetting its two inputs. Either one empty → the Telegram half
// is skipped: no SSM read, no send, no throw.
function telegramConfigured() {
  return Boolean(process.env.TELEGRAM_TOKEN_PARAM) && Boolean(process.env.TELEGRAM_CHAT_ID);
}

async function sendTelegram(alarm) {
  if (!telegramConfigured()) return null;
  // Read inside this half: an SSM failure is a Telegram failure and must not
  // stop the wake (it used to throw from the top of the handler).
  const token = await botToken();
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: formatMessage(alarm) }),
  });
  if (res.ok) return null;
  const body = await res.text();
  console.error(`telegram sendMessage failed: ${res.status} ${body}`);
  return new Error(`telegram sendMessage failed: ${res.status}`);
}

exports.handler = async (event) => {
  for (const record of event.Records || []) {
    let alarm;
    try {
      alarm = JSON.parse(record.Sns.Message);
    } catch {
      alarm = { AlarmName: record.Sns.Subject, NewStateValue: "UNKNOWN", NewStateReason: record.Sns.Message };
    }
    if (!shouldAnnounce(alarm)) {
      // Logged, never silent: a suppressed message must still be auditable, or
      // this becomes the next thing that fails without anyone noticing.
      console.log(
        `suppressed birth-OK for ${alarm.AlarmName} (${alarm.OldStateValue} -> ${alarm.NewStateValue})`,
      );
      continue;
    }
    // Two independent deliveries, BOTH attempted before deciding to fail: a
    // Telegram outage must not suppress the wake, nor the reverse.
    const [telegramErr, wakeErr] = await Promise.all([sendTelegram(alarm).catch((err) => err), wakeAgent(alarm)]);
    if (telegramErr) throw telegramErr;
    if (wakeErr) throw wakeErr;
  }
  return { ok: true };
};
