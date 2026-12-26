import { withSpan } from "../../tracing/internal-spans.js";
import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { currentDryRunScope } from "../../app/dry-run-scope.js";
import { dryRunSent } from "../../app/dry-run-pause.js";
import { liveSeam } from "../../app/dry-run-registry.js";
import type { ChannelSenderSend } from "../../channels/channel-sender.js";
import { ChannelOutcomeKind, isChannelOutcome } from "../../channels/channel-outcome.js";
import type { PauseRecord } from "../../infrastructure/pause-record.js";
import { callInFrame, NoticeTimeoutError, type NoticeCall } from "../../app/pause-notice-call.js";
import { DEFAULT_CHANNEL_TIMEOUT, type PauseChannel } from "./pause-channel.js";
import { askOfPause } from "./pause-chain.js";

/**
 * The channel asked once (#267, #1307, #1492): its `send` called under the channel's timeout, what it returned checked — the
 * decision it gave now, or that the pause waits, with the reference its system gave it and when its `poll` is next due.
 */

/**
 * A channel's `send` threw (not cancelled): the failure of the step that asked, never a tool error
 * the model reads. Internal — the agent loop rethrows it as its `StepError.Agent`, the channel's
 * error as `cause`, so `.onError` match it by class and cause chain (#273 S21).
 */
export class ChannelSendError extends Error {
  override name = "ChannelSendError";

  constructor(channel: string, cause: unknown) {
    super(`channel ${channel}: send() failed`, { cause });
  }
}

/** The channel asked once: its outcome, a failure (not a cancellation) as `ChannelSendError`. */
export async function sentBy(
  channel: Pick<PauseChannel, "name" | "sender">,
  ask: ChannelSenderSend,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const { sender } = channel;
  liveSeam("channel.send");
  try {
    return await sender.send(ask);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    throw new ChannelSendError(channel.name, error);
  }
}

/** What a channel's `send` said: the decision it gave now, or that the step waits (with the pause's reference in its system). */
export type Sent =
  | { readonly decision: unknown }
  | { readonly externalRef?: string | undefined; readonly nextPollIn?: unknown };

/** The reference a channel gave its pause: a key's text, else `send` is refused — never a stored value nobody can read back. */
export function checkedExternalRef(channel: string, given: unknown): string | undefined {
  if (given === undefined) return undefined;
  if (
    keyTextRuleOf(given) !== undefined ||
    // Stryker disable next-line ConditionalExpression: equivalent — keyTextRuleOf already rejects every non-string; this only narrows `given` to `string`
    typeof given !== "string"
  )
    throw new TypeError(`channel ${channel}: externalRef of awaitReply() is a key's text`);
  return given;
}

/** The channel's outcome: the decision it gave now, or what the step waits with (its `externalRef`). */
export async function sendOnce(
  channel: PauseChannel | undefined,
  pause: PauseRecord,
  signal: AbortSignal | undefined,
  within?: Omit<NoticeCall, "timeout">,
): Promise<Sent> {
  // #1620: a dry run asks nobody — its pause policy answers (or the pause waits)
  const dry = currentDryRunScope();
  if (dry !== undefined) return dryRunSent(dry, channel, pause);
  // an owner's pause with no channel asks nobody: it waits for the owner's resume (#1307c)
  if (channel === undefined) return {};
  // a client span of its own (#1611), its masked question beside it; the timeout is the span's too
  const send = (): Promise<unknown> =>
    withSpan(
      {
        name: `channel.${channel.name}.send`,
        operation: "channel",
        kind: "client",
        safeAttributes: { "agboss.channel": channel.name },
      },
      () => sentBy(channel, askOfPause(pause), signal),
    );
  const timeout = channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT;
  const outcome = await (within === undefined
    ? send()
    : callInFrame({ ...within, timeout }, send).catch((error: unknown) => {
        // a send that ran out its timeout is the channel's failure, like any other of its throws
        throw error instanceof NoticeTimeoutError
          ? new ChannelSendError(channel.name, error)
          : error;
      }));
  if (!isChannelOutcome(outcome)) {
    throw new TypeError(
      `channel ${channel.name}: send() must return ChannelOutcome.awaitReply() or ChannelOutcome.decided(…)`,
    );
  }
  return outcome.kind === ChannelOutcomeKind.Decided
    ? { decision: outcome.decision }
    : {
        externalRef: checkedExternalRef(channel.name, outcome.externalRef),
        ...(outcome.nextPollIn === undefined ? {} : { nextPollIn: outcome.nextPollIn }),
      };
}
