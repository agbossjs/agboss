import { assertValidInstant } from "./instants.js";
import { PauseStatus, type PauseRecord } from "./pause-record.js";

/** The poll fields of a pause (#1492): what a close clears, a replacement starts afresh and a send schedules. */

const POLL_FIELDS: ReadonlySet<string> = new Set([
  ...["nextPollAt", "pollClaimedUntil", "pollClaimToken"],
  ...["pollAttempts", "pollConsecutiveFailures", "lastPolledAt", "refusedCandidateIds"],
]);

const CLAIM_FIELDS: ReadonlySet<string> = new Set(["pollClaimedUntil", "pollClaimToken"]);

/** The pause without the fields `drop` names. */
const withoutFields = (pause: PauseRecord, drop: ReadonlySet<string>): PauseRecord =>
  Object.fromEntries(Object.entries(pause).filter(([key]) => !drop.has(key))) as PauseRecord;

/** The pause with no poll state: it is closed, or moved to a new pause that starts its own. */
export const withoutPoll = (pause: PauseRecord): PauseRecord => withoutFields(pause, POLL_FIELDS);

/** The pause without its claim (and nothing else of its poll): the claim is given back or over. */
export const unclaimed = (pause: PauseRecord): PauseRecord => withoutFields(pause, CLAIM_FIELDS);

/**
 * What `markSent` adds when a polling channel's send returned (#1492): a pause still pending is scheduled for its first poll,
 * once the send returned — so a poll never races an unfinished `send` or the re-send look; a closed one is never polled.
 */
export function firstPoll(
  pause: Pick<PauseRecord, "status">,
  nextPollAt: Date | undefined,
): { readonly nextPollAt?: Date } {
  assertValidInstant(nextPollAt, "nextPollAt");
  return nextPollAt !== undefined && pause.status === PauseStatus.Pending ? { nextPollAt } : {};
}
