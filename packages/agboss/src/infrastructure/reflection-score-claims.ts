import type {
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestClaimed,
  ReflectionScoreRequestRow,
  ReflectionScoreRow,
} from "./reflection-score-types.js";

/**
 * Who gets the row of a run a judge scores, and of a `scoreSample` key (#1664): the one decision of every store, over the row as it
 * is. A store asks it in the step that writes the row; the erasure's fences are asked before it.
 */

/** Whether the claim may have the row: its own, or one whose holder's time is up; a run with a verdict is nobody's. */
const isClaimable = (
  kept: Pick<ReflectionScoreRow, "claimId" | "state" | "claimedUntil">,
  claim: Pick<ReflectionScoreClaim, "claimId" | "claimedAt">,
): boolean =>
  kept.state === "claimed" &&
  (kept.claimId === claim.claimId || kept.claimedUntil <= claim.claimedAt);

/**
 * What `claimScore` answers over the `kept` row (`undefined`: there is none). When it is claimed the store writes the claim as the
 * row, `claimed`, with `attempts: lostAttempts + 1` and nothing spent.
 */
export function reflectionScoreClaimed(
  kept: Pick<ReflectionScoreRow, "claimId" | "state" | "attempts" | "claimedUntil"> | undefined,
  claim: Pick<ReflectionScoreClaim, "claimId" | "claimedAt">,
): ReflectionScoreClaimed {
  if (kept === undefined) return { isClaimed: true, lostAttempts: 0 };
  if (!isClaimable(kept, claim)) return { isClaimed: false, state: kept.state };
  // its own attempt is not lost
  return {
    isClaimed: true,
    lostAttempts: kept.attempts - Number(kept.claimId === claim.claimId),
  };
}

/** Whether the claim may have the key: it is the same request's, which did not end, and its holder's time is up. */
const isLost = (
  kept: Pick<ReflectionScoreRequestRow, "requestHash" | "claimedUntil" | "report">,
  claim: Pick<ReflectionScoreRequestClaim, "requestHash" | "claimedAt">,
): boolean =>
  kept.report === undefined &&
  kept.requestHash === claim.requestHash &&
  kept.claimedUntil <= claim.claimedAt;

/**
 * What `claimScoreRequest` answers over the `kept` row (`undefined`: there is none). When it is claimed the store writes the claim as
 * the row, with the answered `spendMicros` and `tokens` and no report.
 */
export function reflectionScoreRequestClaimed(
  kept:
    | Pick<
        ReflectionScoreRequestRow,
        "requestHash" | "claimedUntil" | "spendMicros" | "tokens" | "report"
      >
    | undefined,
  claim: Pick<ReflectionScoreRequestClaim, "requestHash" | "claimedAt">,
): ReflectionScoreRequestClaimed {
  if (kept === undefined) return { isClaimed: true, spendMicros: 0, tokens: 0 };
  if (!isLost(kept, claim))
    return { isClaimed: false, requestHash: kept.requestHash, report: kept.report };
  return { isClaimed: true, spendMicros: kept.spendMicros, tokens: kept.tokens };
}
