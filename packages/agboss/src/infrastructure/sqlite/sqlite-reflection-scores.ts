import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readStoredRow } from "../../core/stored-json.js";
import { reflectionScoreClaimed } from "../reflection-score-claims.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreKey,
  ReflectionScoreSettlement,
} from "../reflection-score-types.js";
import { refusedIfBlocked } from "./sqlite-erasure-claim.js";
import { refusedIfErased, refusedIfGone } from "./sqlite-erasure-late.js";

/**
 * The runs a judge scores, in SQLite (#1664): a claim and its end, each inside the `BEGIN IMMEDIATE` transaction its caller holds —
 * the erasure's fences, the row as it is and the row as it becomes are one step.
 */

const SCORE_KEY = "tenant_id = ? AND execution_id = ? AND judge_hash = ?";

const ScoreRow = z.object({
  claim_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
  state: z.enum(["claimed", "scored", "failed"]),
  attempts: z.number(),
  claimed_until: z.number(),
});

const keyOf = (score: ReflectionScoreKey): readonly [string, string, string] => [
  score.tenantId,
  score.rootExecutionId,
  score.judgeHash,
];

function keptScore(database: DatabaseSync, key: ReflectionScoreKey) {
  const row = database
    .prepare(
      `SELECT claim_id, thread_id, owner_id, state, attempts, claimed_until FROM agboss_reflection_scores WHERE ${SCORE_KEY}`,
    )
    .get(...keyOf(key));
  if (row === undefined) return undefined;
  const parsed = readStoredRow({ what: "reflection score", row, schema: ScoreRow });
  return {
    claimId: parsed.claim_id,
    threadId: parsed.thread_id,
    ownerId: parsed.owner_id ?? undefined,
    state: parsed.state,
    attempts: parsed.attempts,
    claimedUntil: new Date(parsed.claimed_until),
  };
}

/** `claimScore` in the transaction the caller holds. */
export function claimedScore(
  database: DatabaseSync,
  claim: ReflectionScoreClaim,
): ReflectionScoreClaimed {
  refusedIfGone(database, claim, "claimScore");
  refusedIfBlocked(database, claim, claim);
  const claimed = reflectionScoreClaimed(keptScore(database, claim), claim);
  if (!claimed.isClaimed) return claimed;
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_reflection_scores
         (tenant_id, execution_id, judge_hash, claim_id, thread_id, owner_id, state, attempts, claimed_until,
          passed, spend_micros, tokens, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?, NULL, 0, 0, ?)`,
    )
    .run(
      ...keyOf(claim),
      ...[claim.claimId, claim.threadId, claim.ownerId ?? null],
      ...[claimed.lostAttempts + 1, claim.claimedUntil.getTime(), claim.expiresAt.getTime()],
    );
  return claimed;
}

/** `settleScore` in the transaction the caller holds, but for the delta, which the caller adds when it is `true`. */
export function settledScore(
  database: DatabaseSync,
  settlement: ReflectionScoreSettlement,
): boolean {
  const kept = keptScore(database, settlement);
  // not refused for a tree marked as being collected (#1689): it only changes a row the store said it holds, so the collection is
  // called off, and a verdict that is paid for would be lost for a mark that is lifted again
  refusedIfErased(database, settlement, "settleScore");
  refusedIfBlocked(database, settlement, {
    ownerId: kept?.ownerId,
    threadId: kept?.threadId,
  });
  if (kept?.state !== "claimed" || kept.claimId !== settlement.claimId) return false;
  if (settlement.state === "released") {
    database
      .prepare(`DELETE FROM agboss_reflection_scores WHERE ${SCORE_KEY}`)
      .run(...keyOf(settlement));
    return true;
  }
  const passed = settlement.passed === undefined ? null : Number(settlement.passed);
  database
    .prepare(
      `UPDATE agboss_reflection_scores SET state = ?, passed = ?, spend_micros = ?, tokens = ? WHERE ${SCORE_KEY}`,
    )
    .run(
      ...[settlement.state, passed, settlement.spendMicros, settlement.tokens],
      ...keyOf(settlement),
    );
  return true;
}
