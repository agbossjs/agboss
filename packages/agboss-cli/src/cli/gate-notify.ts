import { trustedEnvOf, type CommandContext, type CommandOutcome } from "./context.js";
import { NotifyError, sent, toGitHub } from "./gate-notify-github.js";
import {
  noticeOf,
  noticeText,
  type GateNotice,
  type NoticeSent,
  type NotifyLines,
} from "./gate-notify-text.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** The slack and telegram channels of a gate's `notify`, and the one entry `gate run` calls (#726). */

async function toWebhook(
  notice: GateNotice,
  channel: "slack" | "telegram",
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
): Promise<NoticeSent> {
  const text = noticeText(notice, notice.subjects.join(", "));
  if (channel === "slack") {
    const url = env.AGBOSS_NOTIFY_SLACK_WEBHOOK;
    if (url === undefined)
      throw new NotifyError(
        "the slack channel needs AGBOSS_NOTIFY_SLACK_WEBHOOK in the process's environment",
      );
    await sent(
      await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      }),
      "Slack's webhook",
    );
  } else {
    const { AGBOSS_NOTIFY_TELEGRAM_TOKEN: token, AGBOSS_NOTIFY_TELEGRAM_CHAT: chat } = env;
    if (token === undefined || chat === undefined)
      throw new NotifyError(
        "the telegram channel needs AGBOSS_NOTIFY_TELEGRAM_TOKEN and AGBOSS_NOTIFY_TELEGRAM_CHAT in the process's environment",
      );
    await sent(
      await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text }),
      }),
      "Telegram's bot API",
    );
  }
  return { channel, opened: [], commented: [], messages: 1 };
}

/** Sends the notice on the gate's channel. */
export function sendNotice(
  notice: GateNotice,
  lines: NotifyLines,
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
): Promise<NoticeSent> {
  return lines.channel === "github"
    ? toGitHub(notice, lines, env, fetcher)
    : toWebhook(notice, lines.channel, env, fetcher);
}

/**
 * `gate run`'s outcome, told on the gate's channel when it failed: `result.notified`, or a warning when it could not be.
 * Under `--pr` (`isUnderReview`) the policy is the pull request's own, which may name any channel: nothing is sent, and a
 * warning says so — a notification is a side effect of the trusted gates only (ADR-0038).
 */
export async function notified(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  outcome: CommandOutcome,
  isUnderReview = false,
): Promise<CommandOutcome> {
  const lines = policy.gates?.[trigger]?.notify;
  if (lines === undefined) return outcome;
  if (isUnderReview)
    return warned(
      outcome,
      `notify (${lines.channel}): not sent under --pr — the policy read is the pull request's own, which names no channel the gate trusts`,
    );
  const env = trustedEnvOf(context.io);
  const notice = noticeOf(trigger, outcome, env);
  if (notice === undefined) return outcome;
  try {
    const said = await sendNotice(notice, lines, env, context.io.fetch ?? globalThis.fetch);
    return { ...outcome, result: { ...(outcome.result as object), notified: said } };
  } catch (error) {
    // the error as it names itself (`NotifyError: …`, `TypeError: fetch failed`): never a body the channel answered
    return warned(outcome, `notify (${lines.channel}): not sent — ${String(error)}`);
  }
}

/** The outcome with one more warning. */
function warned(outcome: CommandOutcome, warning: string): CommandOutcome {
  return { ...outcome, warnings: [...(outcome.warnings ?? []), warning] };
}
