import type { DemandQuery } from "./wake-demand.js";
import type { PauseRecipients, PauseScanAfter, PauseSeen } from "./pause-notices.js";
import type { PauseAnswer, PauseRecord } from "./pause-record.js";
import type { PollSchedule } from "./pause-poll-transitions.js";
import type { PauseActor } from "../channels/pause-contexts.js";

/**
 * The poll of a pause its channel sent (#1492, decision 72): the part of `PausedExecutionRepository` a `PollLook` reads and
 * writes — found when due, claimed under a token, rescheduled, released or answered only by the token's holder. Atomic in
 * the way the rest of the contract is (`pause-poll-transitions.ts` states each condition once for every store); the cases are
 * `paused-execution-poll*.cases.ts`.
 */
export abstract class PausePollRepository {
  /**
   * The pauses whose channel's poll is due (#1492): `Pending`, `nextPollAt ≤ at`, unclaimed or with a claim over at
   * `at` (`pollClaimedUntil` absent or `≤ at`), and open at `at` (`expiresAt` absent or after `at`: from its
   * deadline a pause is the expiry's alone, I1, I2), ascending by `(nextPollAt, tenantId, pauseId)`, at most `limit` (1 to
   * 1000; else `RangeError`); with `after` only the pauses past it (a keyset, as the reminder scan's).
   */
  abstract findDuePolls(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]>;

  /**
   * Atomic compare-and-set: claims the pause's poll for `claimToken` until `claimUntil` — only while the poll is due at
   * `now` (as `findDuePolls` reads it), so of two instances reading one pause as due exactly one claims it. Sets
   * `pollClaimedUntil`, `pollClaimToken` and counts `pollAttempts` up (the first poll's `attempt` is 1). Returns the claimed
   * record, `undefined` when it does not apply.
   */
  abstract claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined>;

  /**
   * Atomic: a poll ended and the pause waits on — its next poll is due at `schedule.nextPollAt`, `lastPolledAt` is
   * `schedule.at`, `pollConsecutiveFailures` is `schedule.failures`, the claim is released. A `schedule.externalRef` replaces
   * the stored reference (and the newest entry of the chain of custody); none given leaves it as it is, never unsets it.
   * Only while the pause is `Pending` and its claim is `claimToken`'s: a look that lost its claim (it stalled past it and a peer
   * took the pause) writes nothing. `true` when it applied.
   */
  abstract reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean>;

  /**
   * Atomic: gives the claim back with nothing else changed (the tree is held, or the poll cannot go on): the pause stays
   * due and is polled at once when it can be. Only while `Pending` and the claim is `claimToken`'s. `true` when it applied.
   */
  abstract releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean>;

  /**
   * Atomic: the pause's channel's poll found its answer (#1492) — `Pending → Resolved` with `answer`
   * (`PauseResolution.DecidedOnPoll`, resolved `at`) **only while the claim is `claimToken`'s and `expiresAt` is
   * absent or after `at`** (an answer at or after the deadline is the expiry's), in the same transaction writing a sent
   * pause's `closed` (`Answered`) to the channel and the listeners and clearing the poll state. Returns the record,
   * `undefined` when it does not apply: of a webhook's resume and the poll's answer exactly one records.
   *
   * `actor` (#1520) is who the channel's system verified gave the answer, checked by the core before the call (a key's
   * text, the pause's respondent, its target's `permitAnswer`): kept as the answer's `actor` — `answer.actor` itself is
   * never read — and, like every actor a pause names, under the store's actor write guard (`agboss_actor_rewrites`: an
   * anonymised id is written as its pseudonym) and indexed by its id in the same transaction as the pause's row (the
   * SQLite `agboss_actor_index`; a backend of its own indexes it its way), so `app.eraseData({ actorId })` reaches it.
   * `undefined`: no one gave it.
   *
   * `seen` (`seenOf` of the claimed record the answer was checked over: the same trail length, deadline, assignees and `isSent`)
   * is required: the write applies **only while the pause is still that**. An in-place reassignment and a timeout change keep the
   * claim, so the token alone would record the old assignee's answer for the new one: `undefined`, nothing written.
   */
  abstract resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
    actor: PauseActor | undefined,
    seen: PauseSeen,
  ): Promise<PauseRecord | undefined>;

  /**
   * The pauses and notices a live worker would act on at `now` (#786): a pause past its deadline, to remind of, to poll or
   * to send again, one whose answer no pass took or whose root ended, and a notice due to deliver — each pause once however
   * many of these it is due for. What waits is not counted: a future time, a claim, the deadline of a held or externally
   * paused tree, an erased tree. The pauses are read beside their root's record and marks, on the same backend. Optional
   * until every store has it: `app.readClusterDemand()` refuses a store without it, it never reads 0 for it.
   */
  countDueActions?(now: Date, query?: DemandQuery): Promise<number>;
}
