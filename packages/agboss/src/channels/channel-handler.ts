import type { PauseInputOf } from "../flow/generated-types.js";
import type { PauseAssignment, PauseToolCallSummary, PauseTrailEntry } from "./pause-contexts.js";
import type {
  ChannelPauseAnswerNotTakenEvent,
  ChannelPauseClosedEvent,
  ChannelPauseExpiringEvent,
  ChannelPauseJoinFailedEvent,
  ChannelPauseReassignedEvent,
  ChannelPauseTimeoutChangedEvent,
} from "../pause/notice-events.js";
import type { ChannelOutcome, ChannelPollOutcome } from "./channel-outcome.js";

/** What a channel is asked: the pause's id and the target's typed input. */
export interface ChannelAsk<TTarget> extends PauseAssignment {
  /**
   * The pause's id, a random 128-bit token made once per pause: the channel sends it, the reply
   * resumes it — and it is the idempotency key of the channel's own call.
   */
  readonly pauseId: string;
  /** What it asks, typed by the target (a `@ToolApproval`: the tool call's arguments; an `@ExternalTask`: its `input`). */
  readonly input: PauseInputOf<TTarget>;
  /** The tool call an approval waits on; absent for an external task. */
  readonly toolCall?: PauseToolCallSummary;
  /** When the pause expires; absent: it waits without a deadline. */
  readonly expiresAt?: Date;
  /**
   * The persons the question is for, as the channel names them (a Slack member id, a GitHub login): from the target's
   * `assign`, or the `assignees` of `app.reassignPause` (#946); absent: none is named. Never empty. Only one of them, by the
   * exact `actor.id` the channel verified, or a verified member of `assigneeGroups` may answer, unless the target's
   * `permitAnswer` decides otherwise.
   */
  readonly assignees?: readonly string[];
  /** The pause's chain of custody so far: `opened`, then every reassignment; never empty. */
  readonly trail: readonly PauseTrailEntry[];
  /**
   * The pause this send replaces (#946): the old message's id, so the channel can take its buttons
   * off from `send` — or wait for `onPauseClosed(Reassigned)` of that pause; no order is imposed. Absent
   * on a first send. The old id answers nothing any more; this one is the new pause's capability.
   */
  readonly replaces?: { readonly pauseId: string };
}

/**
 * What a channel's `poll` is asked (#1492): the pause as the channel knows it — its id (the channel's stable
 * idempotency key), the reference its system gave it, what it asks — and how the polling stands. `signal` aborts when the
 * call's `timeout` passes or the instance stops: hand it to the call to the channel's system.
 */
export interface ChannelPollAsk<TTarget> {
  /** The pause's id, as in `ChannelAsk`. */
  readonly pauseId: string;
  /** What `send` (or an earlier `poll`) returned as `externalRef`; absent when none did. */
  readonly externalRef?: string;
  /** What the pause asks, typed by the target. */
  readonly input: PauseInputOf<TTarget>;
  /** The tool call an approval waits on; absent for an external task. */
  readonly toolCall?: PauseToolCallSummary;
  /** When the pause was asked. */
  readonly askedAt: Date;
  /** When the pause expires; absent: it waits without a deadline. */
  readonly expiresAt?: Date;
  /** This poll's number, counting from 1: a poll that failed or timed out and runs again has the next number. */
  readonly attempt: number;
  /** When the last poll ended; absent before the first. */
  readonly lastPolledAt?: Date;
  /** Candidate ids of earlier polls of this pause that the core refused, oldest first, at most 64 (#1569); empty when none. */
  readonly refusedCandidateIds: readonly string[];
  /** Convenience: the newest of `refusedCandidateIds`; absent when none was refused yet (#1569). */
  readonly lastRefusedCandidateId?: string;
  /** Aborted when the call's `timeout` passes or the instance stops. */
  readonly signal: AbortSignal;
}

/**
 * What a channel verifies of a person beside their id. A pause that names a group or an organisation is asked only through a
 * channel that verifies it: through any other nobody could ever answer it, so its step fails at the ask instead.
 */
export interface ChannelVerifies {
  /** Whether it verifies that a person belongs to a group a pause names (`{ group }`), and hands the core the proof. */
  readonly groups?: boolean;
  /** Whether every actor it names carries the `orgId` its system gave. */
  readonly orgs?: boolean;
  /**
   * The one organisation this channel serves (a Slack workspace's id): every person who answers through it must carry this
   * `orgId`, whether or not the pause names assignees. Implies `orgs`.
   */
  readonly orgId?: string;
}

/**
 * The channel contract (#267, #1307): `send`, and the optional notices (#940, #942) —
 * `onPauseClosed`, `onPauseAnswerNotTaken`, `onPauseTimeoutChanged`, `onPauseReassigned` and
 * `onPauseExpiring`, told at least once of what happened to a pause the channel sent. All types
 * take the target class, like `PauseInputOf<X>` takes it; the execution comes through `deps`
 * (`ExecutionContext` or the project's subclass), like in any component. A `@Channel` class needs
 * no `implements`: its methods are checked against this contract through its `target`.
 */
export interface ChannelHandler<TTarget> {
  /** What the channel verifies of the person who answers, beside their id; absent: nothing more. */
  readonly verifies?: ChannelVerifies;
  readonly send: (ask: ChannelAsk<TTarget>) => Promise<ChannelOutcome<TTarget>>;
  /**
   * Optional, with `pollInterval` on the `@Channel` (#1492): asks the channel's own system how a pause it sent stands —
   * a CI run, a batch job, a ticket with no webhook, or a webhook lost. `ChannelOutcome.decided(answer)` answers the
   * pause (as an `app.resume` would: of the two exactly one does); `ChannelOutcome.replied(text)` (#1520) answers it
   * with a person's free-text reply, read by the pause's `@ChannelInterpreter`; `ChannelOutcome.awaitReply({ nextPollIn?,
   * externalRef? })` waits on. `{ actor }` on `decided` or `replied` names the person the channel's system verified:
   * checked as `app.resume`'s actor — its text a key's, the pause's respondent, the target's `permitAnswer` — and an
   * answer refused leaves the pause pending (`pause.poll-rejected`). A throw or a call past the `timeout` never fails
   * the workflow: the poll is retried with a growing pause. It reads only: no write through a port, which `agboss check`
   * rejects, and it may be called more than once for one pause, by any instance.
   */
  readonly poll?: (ask: ChannelPollAsk<TTarget>) => Promise<ChannelPollOutcome<TTarget>>;
  /**
   * Called at least once whenever a pause this channel sent closes — answered (by whom, with the
   * answer, masked), expired, cancelled, withdrawn, its tree ended — in the pause's execution
   * frame, under its call `timeout`, in order per pause; the channel decides whether to update
   * its message. The same `deliveryId` on every redelivery: deduplicate by it. A throw is retried
   * with growing pauses and logged (`pause.notice-failed`), finally set aside (`pause.notice-dead`);
   * it never fails a run, a resume or a cancel. Never called for a pause it decided at once or
   * never sent.
   */
  readonly onPauseClosed?: (event: ChannelPauseClosedEvent<TTarget>) => Promise<void>;
  /** Called at least once when its recorded answer is never applied (its run ended first). */
  readonly onPauseAnswerNotTaken?: (
    event: ChannelPauseAnswerNotTakenEvent<TTarget>,
  ) => Promise<void>;
  /**
   * Called at least once when a pause this channel sent has another deadline (#942, #1307): "due
   * now …" — the new and the previous deadline. Same delivery as `onPauseClosed`.
   */
  readonly onPauseTimeoutChanged?: (
    event: ChannelPauseTimeoutChangedEvent<TTarget>,
  ) => Promise<void>;
  /**
   * Called at least once, once per deadline, `remindBefore` before a pause this channel sent
   * expires (#942): "expiring at …"; again before the new deadline after a change. Same delivery
   * as `onPauseClosed`.
   */
  readonly onPauseExpiring?: (event: ChannelPauseExpiringEvent<TTarget>) => Promise<void>;
  /** Called when a pause this channel sent was reassigned in place, on the same channel (#1307d). */
  readonly onPauseReassigned?: (event: ChannelPauseReassignedEvent<TTarget>) => Promise<void>;
  /**
   * Called at least once, once per pause, when the parallel step an answered pause belongs to did
   * not collect all its answers (#945): "the step failed on <errorCode>; its error path is running".
   * Neutral — the workflow's handler may still carry the work on. Same delivery as `onPauseClosed`.
   */
  readonly onPauseJoinFailed?: (event: ChannelPauseJoinFailedEvent<TTarget>) => Promise<void>;
}
