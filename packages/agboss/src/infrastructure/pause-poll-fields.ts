/**
 * What a pause records of its channel's poll (#1492): when the next one is due, who holds the one in flight and until when,
 * and how the polling went. All timer metadata — no personal data — and all absent on a pause its channel never polls.
 */
export interface PausePollFields {
  /**
   * When the channel's `poll()` is next due (#1492); absent: the pause is not polled (its channel has no `poll`, it was
   * never sent, it was opened under a build without one). Timer metadata, no personal data.
   */
  readonly nextPollAt?: Date;
  /** Until when a `PollLook` holds the pause's poll (a claim over at this time is another look's again); absent: unclaimed. */
  readonly pollClaimedUntil?: Date;
  /** The random token of the claim: only its holder's schedule or answer is written. */
  readonly pollClaimToken?: string;
  /** How many polls were claimed so far; absent: none. The 1-indexed `attempt` of the poll in flight. */
  readonly pollAttempts?: number;
  /** How many polls failed in a row (a throw, a timeout, a bad outcome); absent: none. Backs the poll off. */
  readonly pollConsecutiveFailures?: number;
  /** When the last poll ended and wrote its schedule; absent: none yet. */
  readonly lastPolledAt?: Date;
  /** Opaque candidate ids refused on earlier polls of this pause, oldest first, at most 64 (#1569). No free text, no personal data. */
  readonly refusedCandidateIds?: readonly string[];
}

/** How many refused candidate ids a pause keeps: the oldest is dropped first (#1569). */
export const MAX_REFUSED_CANDIDATES = 64;

/** The longest candidate id a channel may name (#1569). */
export const MAX_CANDIDATE_ID_LENGTH = 256;

const CANDIDATE_ID = new RegExp(`^[\\x21-\\x7e]{1,${String(MAX_CANDIDATE_ID_LENGTH)}}$`, "u");

/** A candidate id a channel named, or `undefined` for none; throws on one that is no `1..256` printable ASCII text without a space (#1569). */
export function checkedCandidateId(candidateId: unknown): string | undefined {
  if (candidateId === undefined) return undefined;
  if (typeof candidateId !== "string" || !CANDIDATE_ID.test(candidateId))
    throw new TypeError("a candidateId is 1 to 256 printable ASCII characters without a space");
  return candidateId;
}
