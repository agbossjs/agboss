import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import { readStoredRow } from "../../core/stored-json.js";
import { reflectionScoreRequestClaimed } from "../reflection-score-claims.js";
import type {
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestClaimed,
  ReflectionScoreRequestUpdate,
} from "../reflection-score-types.js";
import { isStartBlocked } from "./sqlite-erasure-claim.js";

/**
 * The keys of `scoreSample` in SQLite (#1664): a claim and an update, each inside the `BEGIN IMMEDIATE` transaction its caller holds —
 * the erasure's block, the row as it is and the row as it becomes are one step.
 */

const REQUEST_KEY = "tenant_id = ? AND request_key = ?";

const RequestRow = z.object({
  request_hash: z.string(),
  claimed_until: z.number(),
  spend_micros: z.number(),
  tokens: z.number(),
  report: z.string().nullable(),
});

function keptRequest(database: DatabaseSync, tenantId: string, requestKey: string) {
  const row = database
    .prepare(
      `SELECT request_hash, claimed_until, spend_micros, tokens, report
       FROM agboss_reflection_score_requests WHERE ${REQUEST_KEY}`,
    )
    .get(tenantId, requestKey);
  if (row === undefined) return undefined;
  const parsed = readStoredRow({ what: "reflection score request", row, schema: RequestRow });
  return {
    requestHash: parsed.request_hash,
    claimedUntil: new Date(parsed.claimed_until),
    spendMicros: parsed.spend_micros,
    tokens: parsed.tokens,
    report: parsed.report ?? undefined,
  };
}

/** An unfinished erasure of the tenant already passed the table: nothing is written behind it. */
function refusedIfTenantBlocked(database: DatabaseSync, tenantId: string): void {
  if (isStartBlocked(database, { tenantId })) throw new ErasureInProgressError();
}

/** `claimScoreRequest` in the transaction the caller holds. */
export function claimedRequest(
  database: DatabaseSync,
  claim: ReflectionScoreRequestClaim,
): ReflectionScoreRequestClaimed {
  const { tenantId, requestKey, requestHash, claimId, claimedUntil, expiresAt } = claim;
  refusedIfTenantBlocked(database, tenantId);
  const claimed = reflectionScoreRequestClaimed(keptRequest(database, tenantId, requestKey), claim);
  if (!claimed.isClaimed) return claimed;
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_reflection_score_requests
         (tenant_id, request_key, request_hash, claim_id, claimed_until, spend_micros, tokens, report, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      ...[tenantId, requestKey, requestHash, claimId],
      ...[claimedUntil.getTime(), claimed.spendMicros, claimed.tokens, expiresAt.getTime()],
    );
  return claimed;
}

/** `updateScoreRequest` in the transaction the caller holds. */
export function updatedRequest(
  database: DatabaseSync,
  update: ReflectionScoreRequestUpdate,
): boolean {
  const { tenantId, requestKey, claimId, claimedUntil, spendMicros, tokens, report } = update;
  refusedIfTenantBlocked(database, tenantId);
  const { changes } = database
    .prepare(
      `UPDATE agboss_reflection_score_requests
       SET claimed_until = ?, spend_micros = ?, tokens = ?, report = ?, expires_at = MAX(expires_at, ?)
       WHERE ${REQUEST_KEY} AND claim_id = ? AND report IS NULL`,
    )
    .run(
      ...[claimedUntil.getTime(), spendMicros, tokens, report ?? null, claimedUntil.getTime()],
      ...[tenantId, requestKey, claimId],
    );
  return Number(changes) === 1;
}
