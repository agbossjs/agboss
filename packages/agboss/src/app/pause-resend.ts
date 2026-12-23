import { isChannelOutcome, ChannelOutcomeKind } from "../channels/channel-outcome.js";
import { checkedExternalRef, sentBy, type PauseChannel } from "../flow/runtime/pause.js";
import { firstPollOf } from "../flow/runtime/pause-first-poll.js";
import { askOfPause } from "../flow/runtime/pause-chain.js";
import { DEFAULT_CHANNEL_TIMEOUT } from "../flow/runtime/pause-channel.js";
import type { ResendReassigned } from "../application/pause-resend-look.js";
import type { Clock } from "../infrastructure/clock.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { noticesWritten, recipientsIn } from "../pause/index.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import { timedDelivery } from "../metrics/delivery-timing.js";
import type { AppDeps } from "./app-deps.js";
import type { ChannelDecision } from "./channel-decision.js";
import { ownDepsOf } from "./own-deps.js";
import { callInFrame } from "./pause-notice-call.js";
import { pauseFrameOf, pauseTreeOf, treeStateOf } from "./pause-frame.js";

/**
 * The new send of a replacement (#946, #1492): the replacement's channel asked in the pause's frame under its timeout, the
 * replacement marked sent — with the first poll scheduled when the channel polls —, or answered when its channel decides at
 * once. Split from `pause-reassignment.ts`, which makes the replacement; the re-send look calls it for one a crash left unsent.
 */

/** What asking a replacement's channel needs: the app's deps, store and clock, and a stop. */
export interface ResendParts {
  readonly pauses: PausedExecutionRepository;
  readonly clock: Clock;
  readonly deps: AppDeps;
  /** The instance's interruption: a stop that ends the call (the replacement stays unsent for another instance). */
  readonly interruption?: AbortSignal | undefined;
  /** A channel that decides at once for the replacement answers it through this (the channel's own decision). */
  readonly decide: ChannelDecision;
}

/** The pause's channel as its workflow has it now; `undefined`: it is gone, or none was asked (an owner's pause). */
export function channelOf(deps: AppDeps, pause: PauseRecord): PauseChannel | undefined {
  if (pause.channel === undefined) return undefined;
  try {
    return ownDepsOf(deps, pause.workflow).channelOf?.(pause.channel);
  } catch {
    return undefined;
  }
}

/**
 * Asks the replacement's channel in the pause's frame (its tenant, fields and step, under its tool's
 * timeout) with `assignee` and `replaces`, then marks it sent; a channel that decides at once answers it.
 */
export async function sendReplacement(parts: ResendParts, pause: PauseRecord): Promise<void> {
  const { deps, clock } = parts;
  // an owner's pause with no channel: nobody is asked, the replacement just waits (#1307c)
  if (pause.channel === undefined) return markedSent(parts, pause);
  const channel = channelOf(deps, pause);
  if (channel === undefined)
    throw new TypeError(`no channel ${pause.channel}: a reassigned pause cannot be asked`);
  const timeout = channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT;
  const tree = await pauseTreeOf(deps, pause, await treeStateOf(deps, pause));
  const frame = pauseFrameOf(deps, pause, tree);
  const outcome = await timedDelivery(
    pauseTallyOf(deps.pause),
    clock,
    { channel: channel.name, kind: "ask" },
    () =>
      callInFrame({ frame, timeout, clock, interruption: parts.interruption }, () =>
        sentBy(channel, askOfPause(pause), frame.execution.signal),
      ),
    (value) =>
      isChannelOutcome(value) && value.kind === ChannelOutcomeKind.Decided
        ? "decided"
        : isChannelOutcome(value)
          ? "await-reply"
          : "failed",
    parts.interruption,
  );
  if (!isChannelOutcome(outcome))
    throw new TypeError(
      `channel ${channel.name}: send() must return ChannelOutcome.awaitReply() or ChannelOutcome.decided(…)`,
    );
  if (outcome.kind === ChannelOutcomeKind.Decided)
    return answeredAtOnce(parts, pause, channel.name, outcome.decision);
  // a bad reference is the channel's send failure, as in a step's own send: never stored
  const externalRef = checkedExternalRef(channel.name, outcome.externalRef);
  await markedSent(
    parts,
    pause,
    externalRef,
    firstPollOf({ clock, log: deps.log }, channel, outcome.nextPollIn),
  );
}

/** The replacement recorded as sent: asked of its channel, or of nobody (an owner's pause with no channel). */
async function markedSent(
  parts: ResendParts,
  pause: PauseRecord,
  externalRef?: string,
  nextPollAt?: Date,
): Promise<void> {
  const { deps, pauses } = parts;
  await pauses.markSentByTenantIdAndPauseId(
    pause.tenantId,
    pause.pauseId,
    recipientsIn(deps.pause, pause),
    externalRef,
    nextPollAt,
  );
  noticesWritten(deps.pause);
  // asked: the replacement was unsent when this send began and the store marked it
  pauseTallyOf(deps.pause)?.opened(pause);
}

/**
 * A channel that decides at once for a replacement answers it (#946): through the normal answer path
 * — the decision validated, recorded by the store's compare-and-set, the tree moved under its
 * lease — as the channel itself (`answeredBy` its name; a thread owner's pause as its owner). A
 * re-send after a crash that decides again finds the pause answered: applied once.
 */
async function answeredAtOnce(
  parts: ResendParts,
  pause: PauseRecord,
  channel: string,
  decision: unknown,
): Promise<void> {
  await parts.decide(pause, decision, channel);
}

/** One workflow's new send of a replacement (the re-send look's, #946). */
export const resendOf =
  (parts: Omit<ResendParts, "interruption">): ResendReassigned =>
  (pause, interruption) =>
    sendReplacement({ ...parts, interruption }, pause);
