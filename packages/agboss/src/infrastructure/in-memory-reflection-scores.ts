import type { InMemoryDatabase } from "./in-memory-database.js";
import {
  refusedIfBlockedInMemory,
  refusedIfErasedInMemory,
  refusedIfGoneInMemory,
} from "./in-memory-erasure-late.js";
import {
  assertReflectionScoreClaim,
  assertReflectionScoreSettlement,
} from "./reflection-rollup-check.js";
import { reflectionScoreClaimed } from "./reflection-score-claims.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreKey,
  ReflectionScoreSettlement,
} from "./reflection-score-types.js";

/** The runs a judge scores, in memory (#1664): each call is one synchronous step of its caller. */

const keyOf = ({ tenantId, rootExecutionId, judgeHash }: ReflectionScoreKey): string =>
  JSON.stringify([tenantId, rootExecutionId, judgeHash]);

/** `claimScore` in the step the caller holds. */
export function claimedScoreInMemory(
  database: InMemoryDatabase,
  claim: ReflectionScoreClaim,
): ReflectionScoreClaimed {
  assertReflectionScoreClaim(claim);
  refusedIfGoneInMemory(database, claim, "claimScore");
  refusedIfBlockedInMemory(database, claim, claim);
  const { reflectionScores: rows } = database;
  const claimed = reflectionScoreClaimed(rows.get(keyOf(claim)), claim);
  if (!claimed.isClaimed) return claimed;
  const attempts = claimed.lostAttempts + 1;
  rows.set(keyOf(claim), { ...claim, state: "claimed", attempts, spendMicros: 0, tokens: 0 });
  return claimed;
}

/** `settleScore` in the step the caller holds, but for the delta, which the caller adds when it is `true`. */
export function settledScoreInMemory(
  database: InMemoryDatabase,
  settlement: ReflectionScoreSettlement,
): boolean {
  assertReflectionScoreSettlement(settlement);
  const { claimId, state, passed, spendMicros, tokens } = settlement;
  const { reflectionScores: rows } = database;
  const key = keyOf(settlement);
  const kept = rows.get(key);
  // not refused for a tree marked as being collected (#1689): it only changes a row the store said it holds, so the collection is
  // called off, and a verdict that is paid for would be lost for a mark that is lifted again
  refusedIfErasedInMemory(database, settlement, "settleScore");
  refusedIfBlockedInMemory(database, settlement, kept);
  if (kept?.state !== "claimed" || kept.claimId !== claimId) return false;
  if (state === "released") rows.delete(key);
  else rows.set(key, { ...kept, state, passed, spendMicros, tokens });
  return true;
}
