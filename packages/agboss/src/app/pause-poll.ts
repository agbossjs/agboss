import { withSpan } from "../tracing/internal-spans.js";
import { randomBytes } from "node:crypto";
import { liveSeam } from "./dry-run-registry.js";
import { inEffectScope } from "./effect-guard.js";
import {
  ChannelOutcomeKind,
  isChannelPollOutcome,
  type DecidedOutcome,
  type RepliedOutcome,
} from "../channels/channel-outcome.js";
import { POLL_CLAIM_GRACE, pollingOf } from "../channels/channel-polling.js";
import { currentFrame } from "../flow/context/frame.js";
import { DEFAULT_CHANNEL_TIMEOUT } from "../flow/runtime/pause-channel.js";
import { checkedCandidateId } from "../infrastructure/pause-poll-fields.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { executionVersions } from "../run/versions.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";
import { WakeRefusalReason } from "../infrastructure/wake-refusals.js";
import type { PollPause } from "../application/pause-poll-look.js";
import { unsealErrorOf } from "./hold-reason.js";
import { callInFrame } from "./pause-notice-call.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import { timedDelivery } from "../metrics/delivery-timing.js";
import { pauseFrameOf, pauseTreeOf, treeStateOf } from "./pause-frame.js";
import { channelOf } from "./pause-resend.js";
import type { PolledAnswer } from "./channel-decision.js";
import { answeredOn, rejected, waitingOn } from "./pause-poll-answer.js";
import {
  failed,
  isFrozen,
  released,
  treeOf,
  type Claimed,
  type PollParts,
} from "./pause-poll-parts.js";
import { polledActorOf } from "./poll-actor.js";

export type { PollParts } from "./pause-poll-parts.js";

/**
 * One workflow's poll of a pause its channel sent (#1492, decision 72), as the `PollLook` of the pause timers calls it:
 * the pause's tree checked free to move (not held, not paused from outside, no cancel or stop), this build checked able
 * to continue it, the poll claimed (an atomic compare-and-set: of any number of instances one claims it), the channel's
 * `poll(ask)` called in the pause's frame under its `timeout` — read-only for effects —, and its outcome written under
 * the claim's token: the answer recorded (`DecidedOnPoll`: a decision, or a person's reply read by the pause's interpreter, #1520 — with
 * the actor the channel verified, checked first) and the tree moved, or the next poll scheduled. A throw, a
 * timeout or an outcome that cannot be used never fails the workflow: it is told (no payload), counted, and the poll is
 * retried after a pause that grows to `maxPollInterval`. An instance that dies mid-poll leaves its claim to lapse (the
 * channel's timeout and a grace); a peer then polls again, and the stalled one's late write finds the token no longer
 * the pause's and changes nothing.
 */

/** The tree's checkpoint could not be opened (#1401): the framework holds it (#1458) instead of retrying a poll that cannot continue it. */
async function held(parts: PollParts, claim: Claimed): Promise<void> {
  const { pause } = claim;
  const { deps } = parts;
  const reason = HoldReason.CheckpointUnreadable;
  await parts.leasing.raiseFrameworkHold(
    treeOf(pause),
    { reason, heldByBuildId: deps.build?.buildId ?? executionVersions(deps).configHash },
    {
      tenantId: pause.tenantId,
      threadId: pause.threadId,
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
      reason,
    },
  );
  deps.log.warn(
    "execution.held",
    `execution ${pause.rootExecutionId} is held by the framework (${reason}): its poll found a checkpoint no key opens — fix the cause, then lift the hold`,
    { executionId: pause.rootExecutionId, tenantId: pause.tenantId },
  );
  await released(parts, claim);
}

/** The channel's `poll(ask)`, called in the pause's frame under its `timeout`, read-only for effects. */
async function polledOutcome(parts: PollParts, claim: Claimed): Promise<unknown> {
  // Stryker disable next-line StringLiteral: equivalent: a refusal is told as a poll that threw, and the seam it names appears nowhere
  liveSeam("channel.poll");
  const { deps, clock } = parts;
  const { pause, polling, signal } = claim;
  const { channel } = polling;
  const tree = await pauseTreeOf(deps, pause, await treeStateOf(deps, pause));
  const frame = pauseFrameOf(deps, pause, tree, signal);
  const timeout = channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT;
  const refused = pause.refusedCandidateIds ?? [];
  return callInFrame({ frame, timeout, clock, interruption: signal }, () =>
    inEffectScope("poll", channel.name, () =>
      withSpan(
        {
          name: `channel.${channel.name}.poll`,
          operation: "channel",
          kind: "client",
          safeAttributes: { "agboss.channel": channel.name },
        },
        () =>
          polling.poll({
            pauseId: pause.pauseId,
            input: pause.input,
            ...(pause.toolCall === undefined ? {} : { toolCall: pause.toolCall }),
            ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
            askedAt: pause.askedAt,
            ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt }),
            attempt: pause.pollAttempts ?? 1,
            ...(pause.lastPolledAt === undefined ? {} : { lastPolledAt: pause.lastPolledAt }),
            refusedCandidateIds: refused,
            ...(refused.length === 0
              ? {}
              : { lastRefusedCandidateId: refused[refused.length - 1] }),
            // the frame's own signal: it aborts at the timeout and at the instance's stop
            signal: currentFrame()?.execution.signal ?? signal,
          }),
      ),
    ),
  );
}

/** The claimed poll, from the channel's call to what it wrote. */
async function polled(parts: PollParts, claim: Claimed): Promise<void> {
  let outcome: unknown;
  try {
    outcome = await timedDelivery(
      pauseTallyOf(parts.deps.pause),
      parts.clock,
      { channel: claim.polling.channel.name, kind: "poll" },
      () => polledOutcome(parts, claim),
      (value) =>
        !isChannelPollOutcome(value)
          ? "failed"
          : value.kind === ChannelOutcomeKind.AwaitReply
            ? "no-answer"
            : "decided",
      claim.signal,
    );
  } catch (error) {
    // the instance stopped: the claim is given back, the pause is due for the next instance
    if (claim.signal.aborted) return released(parts, claim);
    if (unsealErrorOf(error) !== undefined) return held(parts, claim);
    return failed(parts, claim, "threw");
  }
  if (!isChannelPollOutcome(outcome)) return failed(parts, claim, "invalid-outcome");
  if (outcome.kind === ChannelOutcomeKind.AwaitReply) return waitingOn(parts, claim, outcome);
  let candidateId: string | undefined;
  try {
    candidateId = checkedCandidateId((outcome as { readonly candidateId?: unknown }).candidateId);
  } catch {
    return failed(parts, claim, "invalid-outcome");
  }
  let answer: PolledAnswer | undefined;
  try {
    answer = polledAnswerOf(claim.pause, outcome);
  } catch (error) {
    // who the channel says answered cannot be kept: refused before anything is read or written
    return rejected(parts, claim, error, candidateId);
  }
  if (answer === undefined) return failed(parts, claim, "invalid-outcome");
  return answeredOn(parts, claim, answer, candidateId);
}

/** A polled answer with its checked actor: `undefined` for a reply that is no text (an invalid outcome); throws when the actor is refused. */
function polledAnswerOf(
  pause: PauseRecord,
  outcome: DecidedOutcome<unknown> | RepliedOutcome,
): PolledAnswer | undefined {
  const actor = polledActorOf(pause, outcome);
  const by = actor === undefined ? {} : { actor };
  if (outcome.kind === ChannelOutcomeKind.Decided)
    return { kind: "decision", decision: outcome.decision, ...by };
  const { reply } = outcome as { readonly reply: unknown };
  return typeof reply === "string" && reply.trim() !== ""
    ? { kind: "reply", reply, ...by }
    : undefined;
}

/** One workflow's poll of `pause`: claimed and run, or left alone when it cannot be polled here (nothing is written then). */
export const pollOf =
  (parts: PollParts): PollPause =>
  async (pause, signal, onClaimed) => {
    const { pauses, clock, deps } = parts;
    const polling = pollingOf(channelOf(deps, pause));
    // a pause opened under a build whose channel polled, polled by one whose channel does not (or the reverse): left to the webhook
    if (polling === undefined) return WakeRefusalReason.Unknown;
    if (await isFrozen(parts, pause)) return undefined;
    if (!(await parts.canContinue(pause))) return WakeRefusalReason.Incompatible;
    const token = randomBytes(16).toString("hex");
    const now = clock.now();
    const until = new Date(
      now.getTime() + (polling.channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT) + POLL_CLAIM_GRACE,
    );
    const claimed = await pauses.claimPoll(pause.tenantId, pause.pauseId, now, until, token);
    if (claimed === undefined) return undefined;
    onClaimed();
    await polled(parts, { pause: claimed, token, polling, signal });
    return undefined;
  };
