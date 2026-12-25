import type { PausedExecution } from "../app/paused-runs.js";
import type { HoldShift } from "./pause-hold-shift.js";
import type {
  PauseFilter,
  PauseNoticeClaim,
  PauseNoticeCounts,
  PauseNoticeFacts,
  PauseNoticeKind,
  PausePage,
  PauseRecipients,
  PauseReassignmentChange,
  PauseScanAfter,
  PauseSeen,
  PauseTimeoutChange,
  SetAsideMailbox,
} from "./pause-notices.js";
import type {
  PauseAnswer,
  PauseCancellation,
  PauseExpiry,
  PauseRecord,
  PauseUntakenResolution,
} from "./pause-record.js";
import type { Milliseconds } from "../units/index.js";
import type { ChildExecutionQueueWatch, OnAnswered, OnWatchLost } from "./answer-watch.js";
import { PausePollRepository } from "./pause-poll.repository.js";

export {
  PauseResolution,
  PauseStatus,
  type PauseAnswer,
  type PauseCancellation,
  type PauseExpiry,
  type PauseRecord,
  type PauseUntakenResolution,
} from "./pause-record.js";

/**
 * Infrastructure (#261 S28, #265, #267 S35): the application's paused executions and their pauses.
 *
 * - **The paused tree, by thread** (tenant + thread): the run as it rested and the workflow
 *   version / config hash it paused under (checked on resume).
 * - **Its pauses, by id**: one record per waiting step (its `step.idempotencyKey`), made before
 *   the channel is asked; a resume finds it by `(tenantId, pauseId)` anywhere in the tree and turns
 *   it from `Pending` to `Resolved` with its decision, atomically — of two concurrent resumes of
 *   one pause exactly one does (Q58). A resolved record (`Taken`, `Cancelled`) is kept for
 *   `@Application({ retention: { pauseRecords } })` after it was resolved — a late answer gets
 *   `NotPausedError` — then removed by the recovery sweep (`deleteByResolvedAtBefore`, #267 S107).
 * - **Its deadline** (#910): a resume is refused at or after `expiresAt` in the same atomic step
 *   that would record it, and the closers say how a pause ended (`expire`, `cancel`, `closeUntaken`).
 * - **Its notices** (#910): every change someone must hear of writes its notices — one ordered
 *   mailbox per pause and receiver — in the same transaction as the change; they are claimed,
 *   acknowledged, retried and set aside atomically (`claimNoticesDue` and its siblings).
 *
 * One per application, listed only in `@Application({ providers })`; the built-in default is in
 * memory. A pause survives a restart only when this repository and the checkpointer
 * (`BaseCheckpointSaver`) are both durable. Your own `extends PausedExecutionRepository`.
 */
export abstract class PausedExecutionRepository extends PausePollRepository {
  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip (`SELECT 1`, a `PING`), never a scan — `app.checkReadiness()` calls it under a
   * timeout of its own.
   */
  abstract ping(): Promise<void>;
  /** The execution paused on the tenant's thread; `undefined` when none waits there. */
  abstract findByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<PausedExecution | undefined>;

  /**
   * Keeps a paused execution (one per thread of its `run.tenantId`: a later pause replaces it). It throws
   * `ExecutionError.Erased` (`erasedWriteOf`) and writes nothing once the tree `(run.tenantId, run.runId)` has `erased_at`
   * (#1471): the fence row seeded, locked by its key alone, then tested, first in the write's own transaction.
   *
   * It writes nothing, and says nothing, for an instance that came late (#1889), read from the records in the same
   * transaction: the record of the root `run.runId` has ended (neither queued, running nor paused), or the thread's row
   * is of another run whose record has not ended and was appended after this one's. With no record of the root, or with
   * the records in another database, it keeps the run.
   */
  abstract save(paused: PausedExecution): Promise<void>;

  /** Forgets the thread's paused execution (it was resumed to its end, or cancelled). */
  abstract deleteByTenantIdAndThreadId(tenantId: string, threadId: string): Promise<void>;

  /**
   * Atomic: the pause of `pause.stepKey` in its tenant's tree (`pause.rootExecutionId`) when one
   * exists, else `pause` saved and returned — so a step re-entered (a resume of a sibling, a retry
   * after a crash) keeps its id. A pause of the same step key in another tree is never found (#663):
   * a step key names no tree, so an execution id kept from nowhere and minted again would otherwise
   * take that tree's decision without asking — that step gets a pause of its own. The deadline
   * (`expiresAt`, `expiryBound`, `boundAt`), the reminder (`remindAt`) and the `channel` are kept as
   * written.
   */
  abstract findOrCreateByStepKey(pause: PauseRecord): Promise<PauseRecord>;

  /** The tenant's pause of that id; `undefined` when the tenant has none (another tenant's too). */
  abstract findByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
  ): Promise<PauseRecord | undefined>;

  /** Every pause of the tree, whatever its status. */
  abstract findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly PauseRecord[]>;

  /**
   * Atomic: marks the pause's channel asked, whatever its status (a closed one too — a fast reply
   * or a cancel may have closed it while `send` was returning). Only when `isSent` was false, and
   * in one transaction with it, writes in this order: `opened` (with `expiresAt`) to the listeners;
   * when the pause was changed in place meanwhile (a `reassigned` entry after its `opened`: an expiry's
   * reassignment during the first send), a `reassigned` to the channel and the listeners (`inFirstSendNotices`);
   * when the pause is no longer `Pending`, its `closed` (reason and time by `pauseClosedReasonOf` /
   * `closedAtOf`) to the channel and the listeners — a cancel during `send` must still take the
   * channel's buttons off; when it is a closed-untaken one (`Cancelled` with an answer), its
   * `answerNotTaken` to the same. Returns whether the pause is still `Pending`. Serves I7, I8.
   * With `externalRef` (what the channel's own system calls the pause, from `awaitReply({ externalRef })`)
   * the pause keeps it, and so does its newest chain-of-custody entry; the same write, only while `isSent` was false.
   * With `nextPollAt` (a polling channel's `send` returned `awaitReply`, #1492) a pause still `Pending` is scheduled for its
   * first poll in the same write — a pause is never polled before its send returned, so a poll never races an unfinished
   * `send` or the re-send look.
   */
  abstract markSentByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    recipients: PauseRecipients,
    externalRef?: string,
    nextPollAt?: Date,
  ): Promise<boolean>;

  /**
   * Atomic: turns the pause from `Pending` to `Resolved` with `answer` (`Replied`, resolved `at`)
   * **only while `expiresAt` is absent or after `at`** — in the one step that records it, so no
   * answer is ever recorded at or after the deadline, whatever the sweep did yet (I1, I2) — and
   * returns it; `undefined` when the pause is not pending, past its deadline, or none. A sent
   * pause's `closed` (`Answered`) goes in the same transaction to the channel and the listeners (I7).
   * With `seen` (`seenOf` of the record the answer's `permitAnswer` was asked over: the same trail
   * length, deadline, assignees and `isSent`) the write applies **only while the pause is still that**:
   * an answer permitted for the assignees a pause had is never recorded after an in-place reassignment
   * moved it to others (`undefined`, nothing written; the caller re-reads and retries). Absent: unguarded
   * (an answer with no permit to compare against); the core's `app.resume` always sets it.
   * With `isForWorkers` (`app.enqueueResume`: the caller continues nothing itself) a write that applied also tells every open
   * `watchAnswered` of the tree, once and only after it committed; a signal that cannot be sent never fails the answer. Without it — the caller continues the tree — nobody is told. A
   * store without `watchAnswered` ignores it.
   */
  abstract resolveByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    seen?: PauseSeen,
    isForWorkers?: boolean,
  ): Promise<PauseRecord | undefined>;

  /**
   * Tells this instance of each answer recorded for the workers (`isForWorkers`) by any instance, in any process (#1614):
   * `onAnswered` is a hint with the tree's tenant and root execution and nothing else — never the pause's id, which is the
   * right to answer it, the answer or the person. It is sent once the write that records the answer committed, so
   * the answer is readable when it arrives. A signal lost costs at most one recovery sweep. A watch that breaks is opened
   * again by the store itself, which calls `onBroken` once per break: the answers recorded meanwhile are the sweep's. Neither
   * callback throws. Rejects when it cannot open; the instance asks again at its next sweep. Optional: without it an answer
   * recorded on another instance waits for the sweep. `StoreCapability.WatchAnswered` declares it.
   */
  watchAnswered?(onAnswered: OnAnswered, onBroken?: OnWatchLost): Promise<ChildExecutionQueueWatch>;

  /**
   * Atomic: its channel decided at once (`ChannelOutcome.decided`) — the pause goes from `Pending`
   * to `Taken` with `answer` (`PauseResolution.Decided`) **only while `expiresAt` is absent or after
   * `at`** (as `resolve…`: a decision at or after the deadline is the expiry's) **and the pause is
   * still the one `seen` names** (`seenOf` of the record the step sent: the same trail length,
   * deadline, assignees and `isSent`) — an expiry's in-place reassignment during the first send makes
   * the channel's decision stale, never taken; `false` otherwise (not pending, past its deadline,
   * changed since, or none). The pause was never sent: no notice (I8).
   */
  abstract decideByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    seen: PauseSeen,
  ): Promise<boolean>;

  /**
   * Atomic: turns the pause from `Pending` to `Cancelled` — `Withdrawn` (a `FailFast` sibling
   * failed, a quorum was decided: whatever the time), `Cancelled` (`app.cancel`) or `TreeEnded`;
   * the last two at or after `expiresAt` record `Expired` instead (I3). Returns the closed record,
   * `undefined` when it was not pending. A sent pause's `closed` goes in the same transaction (I7).
   */
  abstract cancelByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseCancellation,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: the pause's deadline passed — only while `Pending` and `expiresAt ≤ at`. With
   * `expiry.answer` it becomes `Resolved`, `DecidedOnExpiry`, the answer kept (`answeredBy`
   * `undefined`); otherwise `Cancelled`, `Expired`, with `expiry.problem` kept when given.
   * `resolvedAt = at`. Returns the record, `undefined` when it does not apply. A sent pause's
   * `closed` (`Expired`) goes in the same transaction (I1, I7).
   */
  abstract expireByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    expiry: PauseExpiry,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: closes an answer no step took — only while `Resolved`: `Cancelled` with `resolution`
   * (`Cancelled` or `TreeEnded`), the answer kept, `resolvedAt = at`. A sent pause's
   * `answerNotTaken` goes to the channel and the listeners in the same transaction, after the
   * `closed` written at its resolve (I8, Q2). Returns the record, `undefined` when it does not apply.
   */
  abstract closeUntakenByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseUntakenResolution,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: changes the deadline (`app.setPauseTimeout`) — only while `Pending` and its `expiresAt`
   * absent or after `at`, only while that stored `expiresAt` is still `change.previousExpiresAt`
   * (the one the caller read; absent: none), and only to a `change.expiresAt` after `at` or to none
   * (never to a past time; later and earlier are both allowed: of two racing changes the one that
   * read the deadline the other wrote loses). Sets `expiresAt` (absent: none), `expiryBound = Pause` and
   * `remindAt` as given, appends a `timeout-changed` entry (the actor and the already masked reason) to
   * the chain of custody and writes `timeout-changed` (`expiresAt`, `previousExpiresAt`, each absent
   * when there was none) in the same transaction. Refused, atomically with the write, when the chain
   * already holds `change.maxExtensions` such entries. Returns the record, `undefined` when it does
   * not apply (I3, I7).
   */
  abstract changeTimeoutByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    change: PauseTimeoutChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: shifts an open pause's deadlines at the lift of its tree's framework hold (#1458, `app.liftHold`):
   * `expiresAt`, `remindAt` and `maxExpiresAt` move later by `shift.delta` — the time the tree was held — once per
   * hold epoch: a pause with `shiftedHoldEpoch >= shift.holdEpoch` is left as it is (a lift retried after a crash
   * never shifts twice), and the pause records `shiftedHoldEpoch = shift.holdEpoch` in the same write. A pause
   * whose deadline was at or before `shift.heldAt` expired before the hold: only marked, never revived. A shifted
   * `expiresAt` is clamped to the immovable `boundAt` (the run's or a quorum's deadline), and a shifted `remindAt`
   * at or after the clamped deadline is cleared. Only while `Pending`. Returns the shifted pause, `undefined` when
   * it did not apply (not open, or already shifted for this epoch). No notice, no chain-of-custody entry: it is the
   * framework's, not a person's.
   */
  abstract shiftForHoldByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    shift: HoldShift,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: moves a `Pending` pause to another addressee (#946) — only while it is `Pending` and
   * `expiresAt` is absent or after `at`. The old pause becomes `Cancelled` / `PauseResolution.Reassigned`
   * with `reassignedTo = replacement.pauseId`, `resolvedAt = at`; the replacement is inserted `Pending`
   * and unsent, a copy of it with its `pauseId` and `assignee`, `reassignedFrom` the old id, `askedAt =
   * at`, and its `stepKey` the old one with any `~r<n>` taken off and `~r<n>` of the next number no
   * pause of the tree uses (`replacementStepKeyOf`), so the unique `(tenant, root, step key)` holds; its
   * deadline, `expiryBound`, `boundAt`, `remindAt`, `branchKeys`, `kind` and `ask` are the old pause's.
   * A sent old pause's `closed` (`Reassigned`) goes to the channel and the listeners in the same
   * transaction (I7); the replacement's `opened` is written by its `markSent`. Returns the replacement,
   * `undefined` when it does not apply (of two racing reassignments, or a reassignment and an answer,
   * exactly one does; I1, I3).
   *
   * A change with no `pauseId` (`PauseInPlaceReassignment`, #1307d) keeps the pause: its `assignees` replaced
   * (absent: released), a `reassigned` entry appended to its chain of custody, its id, target, channel and
   * `externalRef` kept, its deadline replaced when the change sets one, and a `reassigned` notice written to
   * its channel and listeners when it was sent. Returns the changed pause. With `due` the write applies only
   * while the deadline is at or before `at` (an expiry's reassignment), otherwise only while the pause is open;
   * `maxReassignments` refuses it, in the same transaction, once the chain holds that many `reassigned` entries.
   * A replacement made `to` another target or channel is `Pending` and unsent under it, with no `externalRef`.
   * `seen` is required: the write applies only while the pause is still as it was planned against
   * (`seenOf`: the same trail length, deadline, assignees and `isSent`; a pause marked sent since is
   * refused), and a change without one applies to nothing. With
   * `countsAsExtension` a `timeout-changed` entry follows the `reassigned` one — on the replacement
   * as on a pause changed in place — and `maxExtensions` refuses the change, in the same transaction,
   * once the chain holds that many.
   */
  abstract reassignByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    replacement: PauseReassignmentChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined>;

  /**
   * The replacements a reassignment made (`reassignedFrom` set) that are still `Pending` and unsent
   * and were made before `cutoff` (`askedAt < cutoff`), ascending by `(askedAt, tenantId, pauseId)`, at
   * most `limit` (1 to 1000; else `RangeError`); with `after` — the last pause of the page before, its `at`
   * its `askedAt` — only the pauses past it (a keyset, as #942's `after` on the reminder scan): the
   * re-send look (#946) asks their channel again and still reaches the ones behind a stuck first page.
   */
  abstract findPendingUnsentReassignedBefore(
    cutoff: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]>;

  /**
   * Atomic, once: the reminder of a `Pending` pause with `remindAt ≤ at < expiresAt` — clears
   * `remindAt` and writes `expiring` (`expiresAt`) in the same transaction. `false` when it does
   * not apply, the second call included (I7).
   */
  abstract remindByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean>;

  /**
   * Atomic, idempotent: appends a notice of `kind` with `facts` (and `writtenAt = at`) to the
   * pause's mailboxes **unless the pause already has a notice of that kind** — so a pass re-run
   * after a crash writes it once — in any status, **but only when the pause `isSent`** (a pause its
   * channel decided at once never got `opened`, so it gets no `joinFailed` either, I8). Only
   * `JoinFailed` uses it (#945). Returns whether it wrote.
   */
  abstract noticeOnceByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    kind: PauseNoticeKind,
    facts: PauseNoticeFacts,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean>;

  /** Turns a `Resolved` pause to `Taken`: its step took the decision (the pass that ran it returned). */
  abstract markTakenByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<void>;

  /** The pause of the step key in the tenant's tree (the unique key), one indexed read; `undefined` when none. */
  abstract findByTenantIdAndRootExecutionIdAndStepKey(
    tenantId: string,
    rootExecutionId: string,
    stepKey: string,
  ): Promise<PauseRecord | undefined>;

  /**
   * Every tenant's `Pending` pauses with `expiresAt ≤ at`, ascending by `(expiresAt, tenantId,
   * pauseId)`, at most `limit` (1 to 1000; else `RangeError`). With `after` — the last pause of
   * the page before — only the pauses past it in that order (a keyset, #1070): a look that cannot
   * move the first `limit` due pauses still reaches the ones behind them.
   */
  abstract findPendingByExpiresAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]>;

  /**
   * The same on `remindAt`: `Pending` pauses with `remindAt ≤ at`, ascending by `(remindAt,
   * tenantId, pauseId)`, and with `after` — the last pause of the page before, its `at` its
   * `remindAt` — only the pauses past it (#942, #1070): a look that cannot remind the first `limit`
   * due pauses still reaches the ones behind them.
   */
  abstract findPendingByRemindAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]>;

  /**
   * Every tenant's open pauses (`Pending` or `Resolved`) in the store's stable insertion order,
   * `limit` per page (1 to 1000); `after` is the `next` of the page before (an opaque cursor over
   * the monotonic insertion sequence, so a removal between two pages skips nothing). The orphan look.
   */
  abstract findOpenAfter(after: string | undefined, limit: number): Promise<PausePage>;

  /**
   * One tenant's pauses that `filter` selects (statuses, target, `expiresBefore`, assignee,
   * external reference), in the store's insertion order, `limit` per page, `after` as
   * `findOpenAfter`'s. Never another tenant's.
   */
  abstract findPageByTenantId(
    tenantId: string,
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage>;

  /**
   * The pauses of every tenant that `filter` selects, paged as `findPageByTenantId` pages them
   * (#1307e): the operator's cross-tenant look (`app.listPauses({ allTenants: true })`).
   */
  abstract findPageOfAllTenants(
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage>;

  /**
   * What `deleteByResolvedAtBefore(cutoff)` would remove (the retention's log repair, I11), in the
   * store's insertion order, `limit` per page (1 to 1000); `after` is the `next` of the page before
   * (as `findOpenAfter`'s) — so a backlog of any size, closed in one millisecond or not, is read
   * whole, page by page, before anything is removed.
   */
  abstract findClosedByResolvedAtBefore(
    cutoff: Date,
    limit: number,
    after?: string,
  ): Promise<PausePage>;

  /**
   * Removes every `Taken` and `Cancelled` pause of every tenant resolved before `cutoff` (the
   * recovery sweep, `now - retention.pauseRecords`); `Pending` and `Resolved` ones are never
   * removed, and neither is one with a mailbox that is neither fully delivered nor dead (I11), nor
   * a reassigned one (`reassignedTo`) while its replacement is still stored — the step's interrupt
   * names the first pause of the chain, and its re-entry finds the chain by the step key (#946). The
   * mailboxes of a removed pause go with it.
   */
  abstract deleteByResolvedAtBefore(cutoff: Date): Promise<void>;

  /**
   * Claims up to `limit` mailboxes for delivery, ascending by `nextAttemptAt`: of a recipient among
   * `recipients` (`"channel:<name>"` / `"listener:<name>"`), not dead, with undelivered notices,
   * `nextAttemptAt ≤ at`, unclaimed or with an expired claim — each under a fresh random token
   * until `at + claimFor`. A claim holds one mailbox, so a stuck head never holds another (I9).
   */
  abstract claimNoticesDue(
    at: Date,
    limit: number,
    claimFor: Milliseconds,
    recipients: readonly string[],
  ): Promise<readonly PauseNoticeClaim[]>;

  /**
   * Acknowledges the claim's head notice — only when the token is the mailbox's and `until > at`
   * (a zombie's late ack changes nothing): `delivered + 1`, `attempts = 0`, the next notice is the
   * head and due at once. Returns the same claim over the updated mailbox while notices remain,
   * else `undefined` (the claim released; also when the token was lost).
   */
  abstract ackNotice(claim: PauseNoticeClaim, at: Date): Promise<PauseNoticeClaim | undefined>;

  /**
   * Renews the claim while its receiver runs (#1131) — only when the token is the mailbox's and
   * `until > at` (a lapsed claim is never revived: another look may hold the mailbox by now): its
   * `until` becomes `at + claimFor`, never earlier than it was. Returns the renewed claim, or
   * `undefined` when the token was lost.
   */
  abstract renewNotice(
    claim: PauseNoticeClaim,
    at: Date,
    claimFor: Milliseconds,
  ): Promise<PauseNoticeClaim | undefined>;

  /**
   * A failed attempt — only for the mailbox's token: `attempts + 1`, due at `nextAttemptAt`, the
   * last failure's fixed `problem` code (never a message), the claim released. `false` when the
   * token was lost.
   */
  abstract retryNotice(
    claim: PauseNoticeClaim,
    nextAttemptAt: Date,
    problem: string,
  ): Promise<boolean>;

  /** Gives the mailbox up — only for its token: dead, never claimed again (I10). `false` when the token was lost. */
  abstract setAsideNotices(claim: PauseNoticeClaim, at: Date, problem: string): Promise<boolean>;

  /**
   * Sets aside, at most `limit`, every live mailbox — not dead, with undelivered notices, unclaimed
   * or with a claim over at `at` — whose head notice was written before `writtenBefore` (the
   * retention look: the one way a mailbox of a receiver no instance knows ends, I11). Returns them
   * for the log.
   */
  abstract setAsideStaleNoticesBefore(
    writtenBefore: Date,
    at: Date,
    problem: string,
    limit: number,
  ): Promise<readonly SetAsideMailbox[]>;

  /** How many mailboxes wait for delivery (not dead, undelivered) and how many were set aside. */
  abstract countNotices(): Promise<PauseNoticeCounts>;

  /**
   * Removes the thread's paused run only when its run is `runId` — one statement, so another
   * run's paused run, saved since, is never removed (I13).
   */
  abstract deleteByTenantIdAndThreadIdAndRunId(
    tenantId: string,
    threadId: string,
    runId: string,
  ): Promise<void>;
}
