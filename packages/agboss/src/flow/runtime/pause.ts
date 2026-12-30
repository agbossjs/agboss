import { interrupt } from "../../langchain-adapter/graph.js";
import { AGBossError, type MessageErrorOptions } from "../../core/errors.js";
import type { PauseToolCallSummary } from "../../channels/pause-contexts.js";
import { firstPollOf } from "./pause-first-poll.js";
import type { UsageRecord } from "../../finops/usage.js";
import {
  decidedPause,
  logPauseAnswer,
  PauseResolution,
  PauseStatus,
  type PauseAnswer,
  type PauseKind,
  type PauseRecord,
} from "../../infrastructure/pause-record.js";
import { misfitOf } from "../../channels/answer-fit.js";
import type { PauseChannel, PauseTarget } from "./pause-channel.js";
import { sendOnce, type Sent } from "./pause-send.js";
import { timedDelivery } from "../../metrics/delivery-timing.js";
import { PauseExpirySignal } from "./pause-expiry-failure.js";
import {
  assertSameQuestion,
  deciderOf,
  isSpentPauseOfStep,
  livePauseAfter,
} from "./pause-chain.js";
import { noticesWritten, recipientsIn } from "../../pause/index.js";
import { openedPause, type PauseStepSite } from "./pause-open.js";
import { markAsked } from "./pause-asked.js";
import { pauseTallyOf } from "../../pause/pause-tally.js";
import { seenOf } from "../../infrastructure/pause-seen.js";
import type { ComponentRecord } from "./records.js";
import {
  pauseInterruptOf,
  recordCallsBeforePause,
  type PauseInterruptValue,
} from "./pause-calls.js";

/**
 * The pause step (#267 S35): a waiting tool call is recorded by its step's idempotency key before
 * its channel is asked, so a re-entry finds the same `pauseId`. A new record is `Pending`, not
 * sent; the channel is asked once (`send`), then the record is marked sent — only while still
 * `Pending`, so a reply that resolved it during `send` is never overwritten — and the step stops
 * at LangGraph's `interrupt()`. A re-entry of a sent pause goes straight to `interrupt()`; a
 * `Resolved` one gives its decision at once; `ChannelOutcome.decided(…)` closes the record as
 * `Taken` / `PauseResolution.Decided` (no pause; kept for the audit trail, #267 S107). The interrupt's value is the pause's id: a resume maps LangGraph's interrupt ids to the
 * pauses it answered (`resume-map.ts`).
 */

/**
 * What a step asks: whose tool call — or which external task's step (#659) — and the question
 * (`sensitive` fields masked).
 */
export interface PauseQuestion {
  /** What it waits for: the record's `kind`, written as is (0.1.1). */
  readonly kind: PauseKind;
  /** The step that asks: the agent of the tool call (or of a question tool, #712), or the question step. */
  readonly step: string;
  /** What it asks, `sensitive` fields masked: the tool call's arguments, or the role's ask. */
  readonly input: Readonly<Record<string, unknown>>;
  /**
   * The keys of `input` a re-entry compares (#1571): the ask's stable identity; the rest of `input` is told only, so a
   * build that tells it otherwise still finds the pause. Absent: all of `input`.
   */
  readonly identity?: readonly string[];
  /** The tool call an approval waits on; none for a question. */
  readonly toolCall?: PauseToolCallSummary;
  /**
   * What asks, when it is not the step's own component: the external task an agent asks through
   * its tool loop (#712) — the record's `component`.
   */
  readonly component?: ComponentRecord;
}

/** The answer a pause gives its step: the decision (validated by the caller) and who gave it. */
export interface StepAnswer {
  readonly decision: unknown;
  /** Who answered: the resume's `answeredBy` or owner, or the channel that decided at once. */
  readonly by: string;
  /** What reading a free-text reply cost (its interpreter's calls): the step's spend from now on. */
  readonly usage: readonly UsageRecord[];
}

/** A pause that was withdrawn before its answer (its branch cancelled, #267 AC10). */
export class PauseWithdrawnError extends AGBossError {
  static override readonly code = "pause.withdrawn" as const;
  declare readonly code: typeof PauseWithdrawnError.code;
  override name = "PauseWithdrawnError";

  constructor(options: MessageErrorOptions) {
    super(options.message, options);
  }
}

/** Who answered a thread owner's pause on an unowned thread (or a loop run on its own). */
export const THREAD_OWNER = "the thread's owner";

export type { PauseChannel, PauseTarget } from "./pause-channel.js";
export { ChannelSendError, checkedExternalRef, sendOnce, sentBy, type Sent } from "./pause-send.js";
export { branchKeyOf, type BranchKeySite } from "./pause-record-made.js";

/** The channel a pause was sent through, by the name its record keeps; `undefined`: none (an owner's pause). */
export const channelOfPause = (
  target: Pick<PauseTarget, "channels">,
  pause: Pick<PauseRecord, "channel">,
): PauseChannel | undefined => [...target.channels].find(([name]) => name === pause.channel)?.[1];

/**
 * Whether its channel decided the pause's answer: at once, when its deadline passed (#941), or on a poll that names no
 * person (#1492). A poll's answer with an actor (#1520) is that person's: its decider is the delegate's fixed label.
 */
const isDecidedByChannel = ({ resolution }: PauseRecord, answer: PauseAnswer): boolean =>
  resolution === PauseResolution.Decided ||
  resolution === PauseResolution.DecidedOnExpiry ||
  (resolution === PauseResolution.DecidedOnPoll && answer.actor === undefined);

/** Whether the answer's spend was counted already: a channel's decision at once or at the deadline read no reply. */
const isSpendCounted = ({ resolution }: PauseRecord): boolean =>
  resolution === PauseResolution.Decided || resolution === PauseResolution.DecidedOnExpiry;

/**
 * What a pause that closed without an answer is to its step: the expiry's signal when its deadline
 * passed (#941: the asking step fails), else its withdrawal.
 */
const withoutAnswer = (pause: PauseRecord): Error =>
  pause.resolution === PauseResolution.Expired
    ? new PauseExpirySignal(pause)
    : new PauseWithdrawnError({
        message: `pause ${pause.pauseId} was withdrawn: its branch was cancelled`,
      });

/**
 * A pause that is no longer pending, as its step takes it: its decision, or its withdrawal. A
 * `Resolved` answer is marked `Taken` here, durably, before the step acts on it (#939) — so a pass
 * that fails after its tool ran leaves the audit saying the answer was taken, and a tree end never
 * closes it not-taken. A recovery that finds a `Taken` pause whose interrupt still waits runs the
 * step again with that answer. `undefined`: an answer recorded meanwhile that does not fit this build's form (#1614) is not
 * taken — the step waits on, and the tree's holder leaves it to a build that can use it.
 */
async function settledAnswer(
  site: Pick<PauseStepSite, "pauses" | "signal" | "validate">,
  pause: PauseRecord,
): Promise<StepAnswer | undefined> {
  const { answer } = pause;
  if (pause.status === PauseStatus.Cancelled || answer === undefined) throw withoutAnswer(pause);
  if (pause.status === PauseStatus.Resolved) {
    if (misfitOf(answer.decision, site.validate) !== undefined) return undefined;
    // a pass that is stopped runs nothing: its tool never acts, so the answer is not taken
    site.signal?.throwIfAborted();
    await site.pauses.markTakenByTenantIdAndPauseId(pause.tenantId, pause.pauseId);
  }
  // a re-entry of a step its channel decided at once, or on the pause's expiry (#941): the
  // channel's decision, its spend counted already; a poll's reply read by its interpreter (#1520) brings its spend
  const usage = isSpendCounted(pause) ? [] : (answer.usage ?? []);
  if (isDecidedByChannel(pause, answer))
    return { decision: answer.decision, by: pause.channel ?? pause.target, usage };
  const by = deciderOf(pause, answer.actor, THREAD_OWNER);
  return { decision: answer.decision, by, usage };
}

/**
 * A pause the step's own write found no longer pending (`decide` or `markSent` refused it): its live
 * record — a moved pause's replacement — as the step takes it. The answer recorded meanwhile, or the
 * withdrawal or expiry, is honoured; a replacement still waiting stops the step at `interrupt()`
 * (`undefined`). Never what this pass's `send` returned: only a recorded answer is acted on.
 */
async function takenAfterLostWrite(
  site: PauseStepSite,
  pause: PauseRecord,
): Promise<StepAnswer | undefined> {
  const { tenantId } = site.frame.execution.tenant;
  const fresh = (await site.pauses.findByTenantIdAndPauseId(tenantId, pause.pauseId)) ?? pause;
  const live = await livePauseAfter(site.pauses, fresh);
  if (live.status === PauseStatus.Pending) {
    // the same pause, unmarked: this pass asked its channel, an expiry changed it in place meanwhile
    if (live.pauseId === pause.pauseId && !live.isSent)
      await markAsked(site, pause, channelOfPause(site.target, pause));
    return undefined;
  }
  return settledAnswer(site, live);
}

/**
 * The decision the channel gave at once: validated, recorded as `Decided`, logged — only when the
 * store's compare-and-set took it, over the pause as sent (`seenOf`). A pause answered, withdrawn,
 * moved or changed while `send` ran keeps that: the step takes it (`takenAfterLostWrite`).
 */
async function answeredAtOnce(
  site: PauseStepSite,
  pause: PauseRecord,
  given: unknown,
): Promise<StepAnswer | undefined> {
  const decision = site.validate(given);
  const answer = { decision, actor: undefined };
  const at = site.clock.now();
  const isDecided = await site.pauses.decideByTenantIdAndPauseId(
    site.frame.execution.tenant.tenantId,
    pause.pauseId,
    answer,
    at,
    seenOf(pause),
  );
  if (!isDecided) return takenAfterLostWrite(site, pause);
  await logPauseAnswer(site.answers, decidedPause(pause, answer, at), PauseResolution.Decided);
  return { decision, by: pause.channel ?? pause.target, usage: [] };
}

/**
 * Asks a pause's channel once and marks it sent: the answer a channel gave at once, the answer a
 * reply gave meanwhile, or `undefined` while the pause waits (the step then stops at `interrupt()`).
 */
async function sentOnce(site: PauseStepSite, pause: PauseRecord): Promise<StepAnswer | undefined> {
  const { pauses, target } = site;
  const { tenantId } = site.frame.execution.tenant;
  // a pause an expiry or an operator moved to another target's channel is asked by the re-send look, which
  // finds that channel; this step's own target does not have it — never mark it sent unasked
  if (pause.channel !== undefined && channelOfPause(target, pause) === undefined) return undefined;
  await site.onSend();
  const channel = channelOfPause(target, pause);
  const asked = (): Promise<Sent> =>
    sendOnce(channel, pause, site.signal, {
      frame: site.frame,
      clock: site.clock,
      interruption: site.signal,
    });
  // an owner's pause with no channel asks nobody: there is no delivery to count (#1612)
  const sent =
    channel === undefined
      ? await asked()
      : await timedDelivery(
          pauseTallyOf(site),
          site.clock,
          { channel: channel.name, kind: "ask" },
          asked,
          (value) => ("decision" in value ? "decided" : "await-reply"),
          site.signal,
        );
  if ("decision" in sent) return answeredAtOnce(site, pause, sent.decision);
  const recipients = recipientsIn(site, pause);
  const isPending = await pauses.markSentByTenantIdAndPauseId(
    tenantId,
    pause.pauseId,
    recipients,
    sent.externalRef,
    firstPollOf(site, channelOfPause(target, pause), sent.nextPollIn),
  );
  // its notices are written: looked for at once — before `settledAnswer` and `interrupt()` throw
  noticesWritten(site);
  // asked: this pass saw `isSent` false and the store marked it (a re-entry never gets here)
  pauseTallyOf(site)?.opened(pause);
  if (isPending) return undefined;
  // a reply resolved it while `send` was still returning: the step goes on with it
  return takenAfterLostWrite(site, pause);
}

/** Asks the step's question through its pause: the answer, or the step stops at `interrupt()`. */
export async function pauseStep(site: PauseStepSite, question: PauseQuestion): Promise<StepAnswer> {
  const found = await openedPause(site, question);
  assertSameQuestion(found, question);
  // entered again: what its channel's code asked of A2A agents then is the step's still (#1609)
  await recordCallsBeforePause(site.frame, found);
  const pause = await livePauseAfter(site.pauses, found);
  const isPending = pause.status === PauseStatus.Pending;
  if (isPending) site.signal?.throwIfAborted();
  let isLeft = false;
  if (!isPending || !pause.isSent) {
    const answer = await (isPending ? sentOnce(site, pause) : settledAnswer(site, pause));
    if (answer !== undefined) return answer;
    isLeft = !isPending;
  }
  site.signal?.throwIfAborted();
  const asked = pauseInterruptOf(pause.pauseId, site.frame);
  let resumed = interrupt<PauseInterruptValue, unknown>(asked);
  // a resume's value names the pause it answers: one that names an earlier pause of this step that is spent — closed,
  // or its answer taken (#1571: an ask expired before a lift; an approval taken before the move's next) — was that
  // pause's, so this one waits at the step's next interrupt (its LangGraph id may be the earlier one's: the floor gives a
  // task's interrupts one id); any other value is a bug, loud.
  // A value that hands down an answer this build does not take (#1614) lets the step go no further: it waits on
  while (isLeft || (await isSpentPauseOfStep(site.pauses, pause, resumed)))
    resumed = interrupt<PauseInterruptValue, unknown>(asked);
  // a resume answers a pause through its record, never through the interrupt's value
  throw new TypeError(`pause ${pause.pauseId} was resumed without a recorded decision`);
}

export { ChannelSelectError, type PauseStepSite } from "./pause-open.js";
