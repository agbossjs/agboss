import { randomBytes } from "node:crypto";
import { inEffectScope } from "./effect-guard.js";
import { isChannelOutcome, ChannelOutcomeKind } from "../channels/channel-outcome.js";
import {
  backoffOf,
  isPollDelay,
  POLL_CLAIM_GRACE,
  pollDelayOf,
  pollingOf,
  type Polling,
} from "../channels/channel-polling.js";
import { currentFrame } from "../flow/context/frame.js";
import { checkedExternalRef } from "../flow/runtime/pause.js";
import { DEFAULT_CHANNEL_TIMEOUT, type PauseChannel } from "../flow/runtime/pause-channel.js";
import type { Clock } from "../infrastructure/clock.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { executionVersions } from "../run/versions.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import type { PollPause } from "../application/pause-poll-look.js";
import type { AppDeps } from "./app-deps.js";
import { errorNamesOf } from "./error-names.js";
import { unsealErrorOf } from "./hold-reason.js";
import { callInFrame } from "./pause-notice-call.js";
import { pauseFrameOf, pauseTreeOf, treeStateOf } from "./pause-frame.js";
import { channelOf } from "./pause-resend.js";
import type { PollDecision } from "./channel-decision.js";

/**
 * One workflow's poll of a pause its channel sent (#1492, decision 72), as the `PollLook` of the pause timers calls it:
 * the pause's tree checked free to move (not held, not paused from outside, no cancel or stop), this build checked able
 * to continue it, the poll claimed (an atomic compare-and-set: of any number of instances one claims it), the channel's
 * `poll(ask)` called in the pause's frame under its `timeout` — read-only for effects —, and its outcome written under
 * the claim's token: the answer recorded (`DecidedOnPoll`) and the tree moved, or the next poll scheduled. A throw, a
 * timeout or an outcome that cannot be used never fails the workflow: it is told (no payload), counted, and the poll is
 * retried after a pause that grows to `maxPollInterval`. An instance that dies mid-poll leaves its claim to lapse (the
 * channel's timeout and a grace); a peer then polls again, and the stalled one's late write finds the token no longer
 * the pause's and changes nothing.
 */

/** What a workflow's poll reads and writes. */
export interface PollParts {
  readonly pauses: PausedExecutionRepository;
  /** The business clock: when a poll is due, and what it was claimed until. */
  readonly clock: Clock;
  readonly deps: AppDeps;
  /** The tree's marks and the framework's hold. */
  readonly leasing: Pick<ExecutionLeaseRepository, "markedOf" | "raiseFrameworkHold">;
  /** Whether this build may continue the pause's tree (ADR-0043), read-only: it stamps nothing. */
  readonly canContinue: (pause: PauseRecord) => Promise<boolean>;
  /** Checks a polled decision against the pause's answer DTO: throws when it does not fit. */
  readonly validate: (pause: PauseRecord, decision: unknown) => void;
  /** Records the polled answer under the claim's token and moves the tree. */
  readonly decide: PollDecision;
}

const treeOf = (pause: PauseRecord) => ({
  tenantId: pause.tenantId,
  rootExecutionId: pause.rootExecutionId,
});

/** Whether nothing may move the pause's tree now: held, paused from outside, a cancel or a stop asked (its erasure is the pause's removal). */
async function isFrozen(parts: PollParts, pause: PauseRecord): Promise<boolean> {
  const marks = await parts.leasing.markedOf(treeOf(pause));
  return (
    marks.hold !== undefined ||
    marks.pause !== undefined ||
    marks.isCancelRequested ||
    marks.stop !== undefined
  );
}

/** What one claimed poll works on. */
interface Claimed {
  readonly pause: PauseRecord;
  readonly token: string;
  readonly channel: PauseChannel;
  readonly polling: Polling;
  readonly signal: AbortSignal;
}

/** The poll gave the claim up, schedule untouched: the pause stays due for whoever can poll it. */
async function released(parts: PollParts, claim: Claimed): Promise<void> {
  const { pause, token } = claim;
  await parts.pauses.releasePoll(pause.tenantId, pause.pauseId, token).catch(() => false);
}

/** Why a poll counts as failed: told in the log, never with a message or a payload. */
type FailedBecause = "threw" | "invalid-outcome" | "answer-not-recorded";

/** The poll failed: told, counted, and the next one scheduled after a growing pause. */
async function failed(parts: PollParts, claim: Claimed, because: FailedBecause): Promise<void> {
  const { pause, token, polling } = claim;
  const { deps, pauses, clock } = parts;
  const code = because === "invalid-outcome" ? "pause.poll-invalid-outcome" : "pause.poll-failed";
  const text = `the poll of a pause of execution ${pause.rootExecutionId} failed (${because}): it is retried after a growing pause`;
  deps.log.warn(code, text, { tenantId: pause.tenantId, executionId: pause.rootExecutionId });
  pauseTallyOf(deps.pause)?.pollFailed(pause);
  const failures = (pause.pollConsecutiveFailures ?? 0) + 1;
  const at = clock.now();
  const nextPollAt = new Date(at.getTime() + backoffOf(polling, failures));
  await pauses.reschedulePoll(pause.tenantId, pause.pauseId, token, { at, nextPollAt, failures });
}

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
  const { deps, clock } = parts;
  const { pause, channel, signal } = claim;
  const tree = await pauseTreeOf(deps, pause, await treeStateOf(deps, pause.rootExecutionId));
  const frame = pauseFrameOf(deps, pause, tree, signal);
  const timeout = channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT;
  return callInFrame({ frame, timeout, clock, interruption: signal }, () => {
    const poll = channel.sender.poll?.bind(channel.sender);
    if (poll === undefined) throw new TypeError(`channel ${channel.name} has no poll()`);
    return inEffectScope("poll", channel.name, () =>
      poll({
        pauseId: pause.pauseId,
        input: pause.input,
        ...(pause.toolCall === undefined ? {} : { toolCall: pause.toolCall }),
        ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
        askedAt: pause.askedAt,
        ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt }),
        attempt: pause.pollAttempts ?? 1,
        ...(pause.lastPolledAt === undefined ? {} : { lastPolledAt: pause.lastPolledAt }),
        // the frame's own signal: it aborts at the timeout and at the instance's stop
        signal: currentFrame()?.execution.signal ?? signal,
      }),
    );
  });
}

/** The poll found no answer: the next one is scheduled where the channel said, and the reference it gave is kept. */
async function waitingOn(
  parts: PollParts,
  claim: Claimed,
  outcome: { readonly externalRef?: string | undefined; readonly nextPollIn?: unknown },
): Promise<void> {
  const { pause, token, channel, polling } = claim;
  const { nextPollIn } = outcome;
  if (nextPollIn !== undefined && !isPollDelay(nextPollIn))
    return failed(parts, claim, "invalid-outcome");
  let externalRef: string | undefined;
  try {
    externalRef = checkedExternalRef(channel.name, outcome.externalRef);
  } catch {
    return failed(parts, claim, "invalid-outcome");
  }
  const at = parts.clock.now();
  const nextPollAt = new Date(at.getTime() + pollDelayOf(polling, nextPollIn));
  await parts.pauses.reschedulePoll(pause.tenantId, pause.pauseId, token, {
    at,
    nextPollAt,
    failures: 0,
    externalRef,
  });
}

/** The poll found the answer: checked against the answer DTO, recorded under the claim, the tree moved. */
async function decidedOn(parts: PollParts, claim: Claimed, decision: unknown): Promise<void> {
  const { pause, token } = claim;
  try {
    parts.validate(pause, decision);
  } catch {
    return failed(parts, claim, "invalid-outcome");
  }
  // frozen since the call began: the claim is given back, and the poll runs again once the tree moves
  if (await isFrozen(parts, pause)) return released(parts, claim);
  try {
    await parts.decide(pause, decision, token);
  } catch (error) {
    // recorded or not, never a failure of the workflow: told; a pause still waiting under this claim is backed off
    const text = `the answer a poll found for execution ${pause.rootExecutionId} could not be applied (${errorNamesOf(error)})`;
    parts.deps.log.warn("pause.poll-failed", text, {
      tenantId: pause.tenantId,
      executionId: pause.rootExecutionId,
    });
    const now = await parts.pauses.findByTenantIdAndPauseId(pause.tenantId, pause.pauseId);
    if (now?.status === PauseStatus.Pending && now.pollClaimToken === token)
      await failed(parts, { ...claim, pause: now }, "answer-not-recorded");
  }
}

/** The claimed poll, from the channel's call to what it wrote. */
async function polled(parts: PollParts, claim: Claimed): Promise<void> {
  let outcome: unknown;
  try {
    outcome = await polledOutcome(parts, claim);
  } catch (error) {
    // the instance stopped: the claim is given back, the pause is due for the next instance
    if (claim.signal.aborted) return released(parts, claim);
    if (unsealErrorOf(error) !== undefined) return held(parts, claim);
    return failed(parts, claim, "threw");
  }
  if (!isChannelOutcome(outcome)) return failed(parts, claim, "invalid-outcome");
  if (outcome.kind === ChannelOutcomeKind.Decided) return decidedOn(parts, claim, outcome.decision);
  return waitingOn(parts, claim, outcome);
}

/** One workflow's poll of `pause`: claimed and run, or left alone when it cannot be polled here (nothing is written then). */
export const pollOf =
  (parts: PollParts): PollPause =>
  async (pause, signal, onClaimed) => {
    const { pauses, clock, deps } = parts;
    const channel = channelOf(deps, pause);
    const polling = channel === undefined ? undefined : pollingOf(channel);
    // a pause opened under a build whose channel polled, polled by one whose channel does not (or the reverse): left to the webhook
    if (channel === undefined || polling === undefined) return;
    if (await isFrozen(parts, pause)) return;
    if (!(await parts.canContinue(pause))) return;
    const token = randomBytes(16).toString("hex");
    const now = clock.now();
    const until = new Date(
      now.getTime() + (channel.timeout ?? DEFAULT_CHANNEL_TIMEOUT) + POLL_CLAIM_GRACE,
    );
    const claimed = await pauses.claimPoll(pause.tenantId, pause.pauseId, now, until, token);
    if (claimed === undefined) return;
    onClaimed();
    await polled(parts, { pause: claimed, token, channel, polling, signal });
  };
