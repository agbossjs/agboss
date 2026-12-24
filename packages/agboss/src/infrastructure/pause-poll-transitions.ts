import { assertValidInstant, isAtOrBefore, isBefore } from "./instants.js";
import {
  PauseStatus,
  PauseResolution,
  type PauseAnswer,
  type PauseRecord,
} from "./pause-record.js";
import type { PauseSeen } from "./pause-notices.js";
import type { PauseRecipients } from "./pause-record.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import { MAX_REFUSED_CANDIDATES } from "./pause-poll-fields.js";
import { unclaimed } from "./pause-poll-state.js";
import { isSeenAs } from "./pause-seen.js";
import type { PauseTransition } from "./pause-transitions.js";
import { closing, isOpenAt, withExternalRef } from "./pause-transitions.js";

/**
 * The transitions of a pause's poll as pure functions (#1492, decision 72): what the store's compare-and-sets
 * read, so no store reads a condition differently. A poll is claimed under a random token and a time (`claimPoll`);
 * only the holder of that token schedules the next one (`reschedulePoll`), gives the claim back (`releasePoll`)
 * or records the answer it found (`resolveOnPoll`) — a look that stalled past its claim and woke after a peer took
 * the pause finds the token no longer its own, and changes nothing.
 */

/** Whether the pause's poll is due at `at`: pending, sent, scheduled at or before `at`, unclaimed (or its claim over), open. */
export const isPollDueAt = (
  pause: PauseRecord,
  at: Date,
): pause is PauseRecord & { readonly nextPollAt: Date } =>
  pause.nextPollAt !== undefined &&
  isAtOrBefore(pause.nextPollAt, at) &&
  (pause.pollClaimedUntil === undefined || isAtOrBefore(pause.pollClaimedUntil, at)) &&
  isOpenAt(pause, at);

/** The claim of a poll: its random token, and until when it holds. */
export interface PollClaim {
  readonly token: string;
  readonly until: Date;
}

/**
 * `claimPoll`: a due poll is claimed — `pollClaimedUntil` and `pollClaimToken` set, `pollAttempts` one more (so the
 * poll's `attempt` counts from 1) — only while it is due. Of two looks that read the pause as due, the second finds
 * it claimed.
 */
export function claimPollChange(
  pause: PauseRecord,
  at: Date,
  claim: PollClaim,
): PauseTransition | undefined {
  assertValidInstant(at, "at");
  assertValidInstant(claim.until, "until");
  if (!isPollDueAt(pause, at) || !isBefore(at, claim.until)) return undefined;
  return {
    pause: {
      ...pause,
      pollClaimedUntil: claim.until,
      pollClaimToken: claim.token,
      pollAttempts: (pause.pollAttempts ?? 0) + 1,
    },
    notices: [],
  };
}

/** Whether `token` is the token of the pause's live claim: pending, and the token the claim was made under. */
const isClaimedBy = (pause: PauseRecord, token: string): boolean =>
  pause.status === PauseStatus.Pending && pause.pollClaimToken === token;

/** What a poll that went on waiting writes. */
export interface PollSchedule {
  /** When the poll ended. */
  readonly at: Date;
  /** When the next one is due. */
  readonly nextPollAt: Date;
  /** How many polls failed in a row now: 0 after one that answered, one more after a failed one. */
  readonly failures: number;
  /** What the channel's system calls the pause, when the poll said it; absent: the stored one stays. */
  readonly externalRef?: string | undefined;
  /** The candidate id this poll's refusal names (#1569); appended, deduplicated, to the pause's refused ids (newest last, at most 64); absent: they stay. */
  readonly refusedCandidateId?: string | undefined;
}

/** The candidate ids after `id` is refused: it moves to the newest place, and the oldest go past the cap. */
const refusedWith = (
  refused: readonly string[] | undefined,
  id: string | undefined,
): { readonly refusedCandidateIds?: readonly string[] } =>
  id === undefined
    ? {}
    : {
        refusedCandidateIds: [...(refused ?? []).filter((known) => known !== id), id].slice(
          -MAX_REFUSED_CANDIDATES,
        ),
      };

/**
 * `reschedulePoll`: the poll ended without an answer — the next one is due at `nextPollAt`, the claim is given back,
 * `lastPolledAt` is the end of this one; a reference the poll gave replaces the stored one (and the newest entry of the
 * chain of custody), one it did not give is never unset. Only for the holder of the claim's token while pending.
 */
export function reschedulePollChange(
  pause: PauseRecord,
  token: string,
  schedule: PollSchedule,
): PauseTransition | undefined {
  assertValidInstant(schedule.at, "at");
  assertValidInstant(schedule.nextPollAt, "nextPollAt");
  if (!isClaimedBy(pause, token)) return undefined;
  return {
    pause: {
      ...unclaimed(pause),
      ...withExternalRef(pause, schedule.externalRef),
      nextPollAt: schedule.nextPollAt,
      lastPolledAt: schedule.at,
      pollConsecutiveFailures: schedule.failures,
      ...refusedWith(pause.refusedCandidateIds, schedule.refusedCandidateId),
    },
    notices: [],
  };
}

/**
 * `releasePoll`: the claim is given back with nothing else changed — a poll that found its tree held, or one that cannot
 * go on: the pause stays due, and the look after the lift takes it at once. Only for the holder of the claim's token.
 */
export function releasePollChange(pause: PauseRecord, token: string): PauseTransition | undefined {
  return isClaimedBy(pause, token) ? { pause: unclaimed(pause), notices: [] } : undefined;
}

/**
 * `resolveOnPoll`: the poll found the answer — `Pending → Resolved` with `PauseResolution.DecidedOnPoll` (never a
 * delegate's mark), its `closed` notice written with it, its poll state cleared. Who gave it is `actor` alone (#1520: the
 * person the channel's system verified, checked by the core before the write; absent: no one) — the answer's own `actor`
 * is never read, so a store that drops the argument writes no one rather than an unchecked id. Only for the holder of the
 * claim's token, only while the pause is open at `at` (an expiry owns the pause from its deadline: I1, I2), and only while it is
 * still the one the answer was checked over (`seen`): an in-place reassignment keeps the claim, and its new assignee answered
 * nothing.
 */
export function resolveOnPollChange(
  pause: PauseRecord,
  token: string,
  answer: PauseAnswer,
  at: Date,
  recipients: PauseRecipients,
  actor: PauseActor | undefined,
  seen: PauseSeen,
): PauseTransition | undefined {
  assertValidInstant(at, "at");
  if (!isClaimedBy(pause, token) || !isOpenAt(pause, at) || !isSeenAs(pause, seen))
    return undefined;
  const resolved: PauseRecord = {
    ...pause,
    status: PauseStatus.Resolved,
    // who the core checked gave it, or no one; never a delegate's mark (a poll's answer is repaired and logged as itself)
    answer: {
      decision: answer.decision,
      actor: actor === undefined ? undefined : { ...actor },
      ...(answer.usage === undefined ? {} : { usage: answer.usage }),
    },
    resolution: PauseResolution.DecidedOnPoll,
    resolvedAt: at,
  };
  return closing(pause, resolved, at, recipients);
}
