/** What a pause store of contract v2 is written with (#935): its notices, its deadlines and why a pause closed. */
export { closedAtOf, pauseClosedReasonOf } from "../infrastructure/pause-closing.js";
export { PauseExpiryBound } from "../infrastructure/pause-record.js";
export {
  narrowedLimits,
  type PauseEscalationCounts,
  type PauseLimits,
  type PauseLimitsOffer,
} from "../infrastructure/pause-limits-stored.js";
export {
  originalStepKeyOf,
  replacementStepKeyOf,
  type ReplacementKeyed,
} from "../infrastructure/pause-replacement.js";
export { isAsSeen, isSeenAs, seenOf } from "../infrastructure/pause-seen.js";
/**
 * The pure transitions of a pause every store applies atomically (#1307, P6b): what changes the
 * record and which notices it writes, or `undefined` when the condition does not hold. A store calls
 * these over the record it read (a row lock, a transaction, a conditional write) and writes the result;
 * it never restates the rules. Times are `Date`s, compared by instant; an Invalid Date given to one of
 * them (`at`, a deadline it sets, a time of a notice) is a `StoreError.UnreadableRecord`, never "the
 * condition does not hold". `PauseTransition` is the plan a rule makes (what the record becomes and the
 * notices it writes); the `*Change` names are the rules, `PauseTimeoutChange` the input of `timeoutChange`.
 * `onceNotices` is the rule of `noticeOnceByTenantIdAndPauseId`: the notices of one kind a sent pause owes.
 */
export {
  cancelChange,
  closeUntakenChange,
  decideChange,
  expireChange,
  isDueAt,
  isOpenAt,
  markSentChange,
  onceNotices,
  remindChange,
  resolveChange,
  type PauseTransition,
} from "../infrastructure/pause-transitions.js";
export { timeoutChange } from "../infrastructure/pause-timeout-change.js";
/**
 * The poll of a pause (#1492): what `findDuePolls`, `claimPoll`, `reschedulePoll`, `releasePoll` and
 * `resolveOnPollByTenantIdAndPauseId` apply atomically. `isPollDueAt` is the condition of a due poll (the scan and the claim read
 * it), `withoutPoll` the record with no poll state (what every close leaves), `PollSchedule` the input of `reschedulePollChange`.
 */
export {
  claimPollChange,
  isPollDueAt,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
  type PollClaim,
  type PollSchedule,
} from "../infrastructure/pause-poll-transitions.js";
export { withoutPoll } from "../infrastructure/pause-poll-state.js";
export { reassignChange } from "../infrastructure/pause-reassign-transition.js";
export { reassignedPause } from "../infrastructure/pause-replacement.js";
export { inFirstSendNotices, openingNotices } from "../infrastructure/pause-notice-plans.js";
export { isWithinCap } from "../infrastructure/pause-limits-stored.js";
export type { PlannedNotice } from "../infrastructure/pause-mailboxes.js";
/**
 * Moments of a pause (#1307, G3): compare two `Date`s with these, never with `===` (a reference
 * compare); read a time a store kept as text with `instantOfText`, which accepts only what
 * `toISOString()` writes and throws `StoreError.UnreadableRecord` for anything else.
 */
export {
  assertValidInstant,
  instantOfText,
  isAtOrBefore,
  isBefore,
  sameInstant,
} from "../infrastructure/instants.js";
/** Every time of a pause a store is about to keep: an Invalid Date is refused (`StoreError.UnreadableRecord`) before the write. */
export { assertPauseInstants } from "../infrastructure/pause-instants-valid.js";
/** The same for a pause answer record the answer log keeps (`PauseAnswerRecord`: `askedAt`, `resolvedAt`, `trail`). */
export { assertPauseAnswerInstants } from "../infrastructure/pause-answer-instants.js";
export {
  NO_RECIPIENTS,
  PauseNoticeKind,
  recipientKeysOf,
  type PauseTimeoutChange,
  type PauseFilter,
  type PauseMailbox,
  type PauseNotice,
  type PauseNoticeClaim,
  type PauseNoticeCounts,
  type PauseNoticeFacts,
  type PausePage,
  type PauseRecipients,
  type PauseReplacement,
  type PauseScanAfter,
  type SetAsideMailbox,
} from "../infrastructure/pause-notices.js";
export type {
  PauseExpiry,
  PauseFirstClose,
  PauseUntakenResolution,
} from "../infrastructure/pause-record.js";
export type { PausePollFields } from "../infrastructure/pause-poll-fields.js";

// store-implementer names no application code needs (moved out of the root entry, #1307)
export { pauseKeyOf } from "../infrastructure/pause-record.js";
export type { PauseAnswer, PauseSite } from "../infrastructure/pause-record.js";
export type {
  PauseDeadlineSet,
  PauseSeen,
  PauseInPlaceReassignment,
  PauseReassignmentChange,
} from "../infrastructure/pause-notices.js";
// the records of a pause an application reads too
export type {
  PauseCancellation,
  PausedExecution,
  PauseRecord,
  PauseTrailEntry,
  PendingApproval,
  PendingPause,
  PendingPauseBase,
  PendingQuestion,
  WaitingPause,
} from "../index.js";
// the pause that takes another's place (#1324), and the shift of a pause's hold (#1471): rules every store keeps the same
export {
  replacementPause,
  type PauseReplacementInput,
} from "../infrastructure/pause-replacement.js";
export {
  holdShiftChange,
  takenChange,
  type HoldShift,
} from "../infrastructure/pause-hold-shift.js";
