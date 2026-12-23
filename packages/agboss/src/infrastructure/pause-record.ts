import { randomBytes } from "node:crypto";
import type { PauseRespondent } from "../pause/respondent.js";
import type {
  PauseActor,
  PauseToolCallSummary,
  PauseTrailEntry,
} from "../channels/pause-contexts.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import { lazyLoad } from "./clock.js";
import { isBefore } from "./instants.js";
import type { PauseAnswerLog } from "./pause-answer-log.js";
import type { PauseEscalationCounts } from "./pause-limits-stored.js";
import type { PausePollFields } from "./pause-poll-fields.js";

/**
 * One pause of an execution tree as the application records it (#267 S35): made once per waiting
 * step — keyed by the step's idempotency key — before its channel is asked, so a retried `send`
 * and a re-entry after a sibling's answer find the same `pauseId`.
 */

/** What bound a pause's deadline: its own `expiresIn`, the run's deadline, or a quorum's. */
export enum PauseExpiryBound {
  Pause = "pause",
  RunDeadline = "run-deadline",
  Quorum = "quorum",
}

/** Why an expiry decision fell back to failing the step (#941). */
export enum ExpiryProblem {
  HandlerFailed = "handler-failed",
  HandlerTimeout = "handler-timeout",
  AnswerInvalid = "answer-invalid",
}

/** Why a pause closed, as an error or a notice names it; derived by `pauseClosedReasonOf`. */
export enum PauseClosedReason {
  Answered = "answered",
  Expired = "expired",
  Cancelled = "cancelled",
  Withdrawn = "withdrawn",
  TreeEnded = "tree-ended",
  Reassigned = "reassigned",
}

/** Who hears of a pause's changes: the channel it asked (when it listens) and the listeners. */
export interface PauseRecipients {
  /** The channel's name; set only when its channel overrides at least one hook (#940). */
  readonly channel?: string;
  /** Every listener's name (kebab-case). */
  readonly listeners: readonly string[];
}

/** No one: a transition that tells nobody — what a call that predates notices passes. */
export const NO_RECIPIENTS: PauseRecipients = { listeners: [] };

export { pauseKeyOf, pauseKeyOfColumns } from "./pause-key.js";

/** Where a pause is (#265, Q58; #267 AC10). */
export enum PauseStatus {
  /** Waiting for its decision. */
  Pending = "pending",
  /** A resume recorded its decision; the tree's lease holder continues it. */
  Resolved = "resolved",
  /**
   * Its step took the decision and went on (or its channel decided at once): kept for
   * `retention.pauseRecords`, so a late second answer gets `NotPausedError`.
   */
  Taken = "taken",
  /** Dropped: withdrawn (a `FailFast` sibling failed, a quorum was decided) or cancelled. */
  Cancelled = "cancelled",
}

/** How a pause was resolved (#267 S107): the audit trail of `ExecutionRecord.pauses`. */
export enum PauseResolution {
  /** Its channel decided at once (`ChannelOutcome.decided`): the step never paused. */
  Decided = "decided",
  /** Its channel awaited a reply (`awaitReply()`) and `app.resume` answered it. */
  Replied = "replied",
  /** A `FailFast` sibling failed, or its launch's quorum was decided, before an answer. */
  Withdrawn = "withdrawn",
  /** `app.cancel` before an answer. */
  Cancelled = "cancelled",
  /** Its tree finished or failed before an answer was taken (#910). */
  TreeEnded = "tree-ended",
  /** Its deadline passed with no answer: the step fails, or a run deadline or a quorum bound it. */
  Expired = "expired",
  /** Its deadline passed and its channel decided the answer. */
  DecidedOnExpiry = "decided-on-expiry",
  /** Moved to a new pause (#946; the value is reserved here). */
  Reassigned = "reassigned",
  /** Its channel's `poll()` found the answer (#1492, `ChannelOutcome.decided` of a poll): no person answered it. */
  DecidedOnPoll = "decided-on-poll",
}

/** The ways a pause closes without an answer by a cancel: what `cancel…` takes. */
export type PauseCancellation =
  PauseResolution.Withdrawn | PauseResolution.Cancelled | PauseResolution.TreeEnded;

/** What a resolved pause whose answer no step took is closed as. */
export type PauseUntakenResolution = PauseResolution.Cancelled | PauseResolution.TreeEnded;

/** How an expiry closes a pause: with the channel's answer, or without; why it fell back to fail. */
export interface PauseExpiry {
  readonly answer?: PauseAnswer;
  readonly problem?: ExpiryProblem;
}

/** What answered a pause: the validated decision, who gave it, and what reading a reply cost. */
export interface PauseAnswer {
  readonly decision: unknown;
  /**
   * Who answered: the `actor` of a delegate pause's resume, the thread's owner (`{ id: ownerId }`)
   * for an owner's pause; `undefined` for a thread without an owner, or a channel that decided at
   * once.
   */
  readonly actor: PauseActor | undefined;
  /**
   * `true` when the delegate channel itself decided this answer — the replacement of a reassigned
   * send that `ChannelOutcome.decided` answered at once (#1193) — not a person's reply. The store
   * keeps it as written, so after a crash the retention repair logs the pause `decided`, not
   * `replied` (#1197). Absent for a person's answer.
   */
  readonly byDelegate?: true;
  /**
   * The model calls of its reply interpreter (`app.resume({ pauseId, reply })`): already in the
   * ledger, added to the execution's spend when its step takes the answer.
   */
  readonly usage?: readonly UsageRecord[];
}

/** Where in the tree a pause waits: its execution, its step and the tree it belongs to. */
export interface PauseSite {
  readonly tenantId: string;
  readonly threadId: string;
  /** The root of its execution tree (the tree's lease and stores are keyed by it). */
  readonly rootExecutionId: string;
  /** The execution it waits in: the root's own id, or a child's (#263). */
  readonly executionId: string;
  /** The workflow of that execution (`@Workflow({ name })`). */
  readonly workflow: string;
  /** `step.idempotencyKey` of the waiting tool call: one pause per step key. */
  readonly stepKey: string;
  /** The step's node (`critic-agent#2` for a copy) and visit: a launch's branch is found by them. */
  readonly nodeId: string;
  readonly visitNumber: number;
  readonly itemIndex: number | undefined;
  /** Which copy of a repeated agent waits (#273), from 1. */
  readonly copyNumber: number;
  /** The waiting agent with its join keys (#268 S93); absent on a pause stored before them. */
  readonly component?: ComponentRecord;
  /** The tool-loop iteration whose move asked (#268 S93); absent before it. */
  readonly toolLoopIteration?: number;
  /** The step's validation attempts when it asked (#268 S93); absent before it. */
  readonly validationAttempts?: number;
  /**
   * The launch branches it waits under (#337): the key of its own step and of every step that
   * launched one of its executions — `${executionId}:${nodeId}:${visitNumber}[:${itemIndex}]` — so a
   * decided quorum or a `FailFast` failure finds it inside a child too; absent before #337.
   */
  readonly branchKeys?: readonly string[];
}

/** What a pause waits for and what a question asks (0.1.1: stored on every pause record). */

/** What a pause waits for (#659): a tool call's approval, or an external task's output. */
export enum PauseKind {
  /** An agent's tool call through its `@ToolApproval`: `input` is its arguments, `toolCall` names the call. */
  Approval = "approval",
  /** An `@ExternalTask`'s step or tool (#659, #712): `input` is the task's input, the answer its `output` DTO. */
  ExternalTask = "external-task",
}

/**
 * What a pause asks, as the framework made it and a store keeps it: a plain object — the gated
 * tool's arguments for an approval, the external task's input for a question — `sensitive` fields
 * masked, tokenized by the pause's own workflow's PII policy. Anything but an object (`null`, an
 * array, a text) throws `TypeError`.
 */
export function pauseInputOf(input: unknown): Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new TypeError(`a pause's input is an object, not ${JSON.stringify(input)}`);
  return input as Readonly<Record<string, unknown>>;
}

/** How and when a pause first closed with an answer: what a later untaken close keeps (#935). */
export interface PauseFirstClose {
  /** `Replied`, or `DecidedOnExpiry` when an expiry decided it. */
  readonly resolution: PauseResolution;
  /** When it closed: the answer's time, or the time an expiry decided it. */
  readonly resolvedAt: Date;
}

/** A pause: its id, where it waits, what it asks and where it is. */
export interface PauseRecord extends PauseSite, PausePollFields {
  /** A random 128-bit token (hex), made once per pause: the right to answer it (AC3). */
  readonly pauseId: string;
  /**
   * What it waits for (0.1.1: stored, written by the step that pauses): a tool call's approval or
   * a question role's answer — what `input` is. A store keeps it as written, never infers it.
   */
  readonly kind: PauseKind;
  /**
   * The step that asks: the agent whose tool call waits (an agent asking a question role through
   * its tool, #712, too), or a question role's step (#659).
   */
  readonly step: string;
  /** The pause target it waits under: the `@ToolApproval`'s or `@ExternalTask`'s name. */
  readonly target: string;
  /** The `@Channel` asked; absent for an owner's pause no channel serves (nobody is asked). */
  readonly channel?: string;
  /** Who may answer it (its target's `respondent`). */
  readonly respondent: PauseRespondent;
  /**
   * What it asks, `sensitive` fields masked and PII tokenized: the arguments of the tool call an
   * approval waits for, or a question role's ask (#659) — told apart by `kind`.
   */
  readonly input: Readonly<Record<string, unknown>>;
  /** The tool call an approval waits on; `undefined` for a question, which waits on none. */
  readonly toolCall?: PauseToolCallSummary;
  /**
   * Who the pause is for (a Slack user, an address, a queue's members): the 1-of-N pool a delegate
   * answers from; `undefined`: nobody in particular. Set on a replacement (#946), never empty.
   */
  readonly assignees?: readonly string[];
  /** The id the channel's own system gave the pause (a ticket key), kept as the channel returned it. */
  readonly externalRef?: string;
  /** The chain of custody: `opened`, then every reassignment, newest last. Never empty. */
  readonly trail: readonly PauseTrailEntry[];
  readonly status: PauseStatus;
  /** Whether its channel's `send` returned (`awaitReply`): a re-entry does not ask again. */
  readonly isSent: boolean;
  /** When it was made, before its channel was asked (the application's `Clock`). */
  readonly askedAt: Date;
  /**
   * When the pause was first asked: `askedAt` of its first pause, kept by every
   * replacement. The total wait (`maxExpiresAt`) counts from it, never from a reassignment (#1307).
   */
  readonly firstAskedAt: Date;
  /**
   * The latest instant the pause may wait until: its target's `escalationLimits.maxTotalTimeout`
   * counted from `firstAskedAt`, materialized when it was opened and only ever lowered (the smaller
   * instant) by a move to another target (#1307, Q-D); absent: no such limit. Read from the record,
   * never recomputed from the application's present configuration.
   */
  readonly maxExpiresAt?: Date;
  /**
   * The most deadline changes and reassignments its chain may hold, materialized as `maxExpiresAt` is
   * (`{}`: none). Always present: a record without it is not one this version wrote and is not read.
   */
  readonly escalationLimits: PauseEscalationCounts;
  /** The answer, once `Resolved` (or decided at once). */
  readonly answer?: PauseAnswer;
  /** How it was resolved; `undefined` while `Pending`. */
  readonly resolution?: PauseResolution;
  /** When it was resolved; a resolved record is kept `retention.pauseRecords` after it. */
  readonly resolvedAt?: Date;
  /** Its deadline: absolute, on the application's `Clock` (D9); absent: none. */
  readonly expiresAt?: Date;
  /** Which of the three bounds set `expiresAt`. */
  readonly expiryBound?: PauseExpiryBound;
  /** When its reminder is due; absent once reminded, or none. */
  readonly remindAt?: Date;
  /** Why an expiry decision fell back to failing the step (#941). */
  readonly expiryProblem?: ExpiryProblem;
  /**
   * Set by `closeUntaken`, which overwrites `resolution` and `resolvedAt` with the untaken close:
   * how and when the answer first closed the pause (`Replied`, `DecidedOnExpiry`), so the reason and
   * time a channel is told never depend on when `markSent` runs. A store keeps it as written.
   */
  readonly closedFirst?: PauseFirstClose;
  /** The smaller of the run's and a quorum's deadline at creation: an extension never passes it (#942). */
  readonly boundAt?: Date;
  /**
   * The hold epoch (#1458) this pause's deadlines were last shifted for at an `app.liftHold`: a pause shifted
   * for an epoch is not shifted for it again (a lift retried after a crash shifts each pause once). Absent: never.
   */
  readonly shiftedHoldEpoch?: number;
  /** The pause that replaced this one (#946), once `Cancelled / Reassigned`. */
  readonly reassignedTo?: string;
  /** The pause this one replaces (#946): made unsent, its channel asked again. */
  readonly reassignedFrom?: string;
  /**
   * The W3C `traceparent` of the step that paused (#1611): what the resumed pass links to
   * (`pause-resume`) instead of continuing a trace that may be days old. Only the validated hex
   * `traceparent` — no `tracestate`, no personal data. Absent on a pause opened before it, or outside a traced step.
   */
  readonly traceparent?: string;
}

/**
 * A pause of a question role (#659, #712): its `kind` says, never its component. Any other value
 * than the two kinds — a store that does not keep `kind` — throws: never read as an approval.
 */
export function isQuestionPause(pause: Pick<PauseRecord, "kind" | "pauseId">): boolean {
  switch (pause.kind) {
    case PauseKind.ExternalTask:
      return true;
    case PauseKind.Approval:
      return false;
    default:
      throw new TypeError(
        `pause ${pause.pauseId}: kind ${String(pause.kind)} is no PauseKind — a pause store keeps PauseRecord.kind as written`,
      );
  }
}

/** A pause of an agent's tool call: its `toolCall` is the call (every pause before #659). */
export type ApprovalPauseRecord = PauseRecord & { readonly toolCall: PauseToolCallSummary };

/** Whether a pause approves a tool call (not a question role's, #659). */
export const isApprovalPause = (pause: PauseRecord): pause is ApprovalPauseRecord =>
  !isQuestionPause(pause);

/** The tool call a pause waits on; `undefined` for a question (#659), which waits on none. */
export const callIdOfPause = (pause: PauseRecord): string | undefined =>
  isApprovalPause(pause) ? pause.toolCall.callId : undefined;

/**
 * What a reply interpreter reads as the question of a pause: an approval's call as the agent made
 * it (`callId`, `tool`, `summary`, its `arguments`), a question's ask as it is.
 */
export const replyAskOf = (pause: PauseRecord): unknown =>
  pause.toolCall === undefined ? pause.input : { ...pause.toolCall, arguments: pause.input };

/** A pause's id: a cryptographically random 128-bit token, made once per pause (AC3). */
export const newPauseId = (): string => randomBytes(16).toString("hex");

/** The pause answered by `app.resume`: `Resolved` with its answer, `Replied`. */
export const resolvedPause = (pause: PauseRecord, answer: PauseAnswer, at: Date): PauseRecord => ({
  ...pause,
  status: PauseStatus.Resolved,
  answer,
  resolution: PauseResolution.Replied,
  resolvedAt: at,
});

/** The pause its channel decided at once: `Taken` with the channel's decision, `Decided`. */
export const decidedPause = (pause: PauseRecord, answer: PauseAnswer, at: Date): PauseRecord => ({
  ...pause,
  status: PauseStatus.Taken,
  answer,
  resolution: PauseResolution.Decided,
  resolvedAt: at,
});

/** The pause closed without an answer: `Cancelled`, withdrawn or cancelled. */
export const cancelledPause = (
  pause: PauseRecord,
  resolution: PauseCancellation,
  at: Date,
): PauseRecord => ({
  ...pause,
  status: PauseStatus.Cancelled,
  resolution,
  resolvedAt: at,
});

/** Whether a pause closed for good without an answer: expired, withdrawn, ended with its tree. */
export const isClosedUnanswered = (pause: PauseRecord): boolean =>
  pause.status === PauseStatus.Cancelled
    ? pause.reassignedTo === undefined
    : pause.status !== PauseStatus.Pending && pause.answer === undefined;

/** The tree key an operator's lift marks a pause under that had closed unanswered before it (#1571): its ask is spent. */
export const askLiftedKeyOf = (pauseId: string): string => `@agboss/ask-lifted/${pauseId}`;

/** Whether a resolved record's retention is over: `Taken` or `Cancelled`, resolved before `cutoff`. */
export const isExpiredPause = (pause: PauseRecord, cutoff: Date): boolean => {
  // a record with no time of its own is no older than the cutoff
  return (
    (pause.status === PauseStatus.Taken || pause.status === PauseStatus.Cancelled) &&
    pause.resolvedAt !== undefined &&
    isBefore(pause.resolvedAt, cutoff)
  );
};

/** Writes how a pause was resolved into its tree's execution records (the log loads on first use). */
export const logPauseAnswer = async (
  log: PauseAnswerLog,
  pause: PauseRecord,
  resolution: PauseResolution,
): Promise<void> => {
  const { logPauseAnswer: write } = await lazyLoad(import("./pause-answer-log.js"));
  await write(log, pause, resolution);
};

/**
 * Who may answer a pause: its `respondent`. A record of a store of yours that names none is refused —
 * 0.1.0's `answeredBy` is not read as an alias of it.
 */
export function pauseRespondentOf(pause: {
  readonly respondent?: PauseRespondent | undefined;
}): PauseRespondent {
  const { respondent } = pause;
  if (respondent === undefined) throw new TypeError("a pause record names who may answer it");
  return respondent;
}
