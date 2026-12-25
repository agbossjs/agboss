import { ErasureInProgressError } from "../core/erasure-errors.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { isStartBlockedInMemory } from "./in-memory-start-blocks.js";
import { reflectionScoreRequestClaimed } from "./reflection-score-claims.js";
import {
  assertReflectionScoreRequestClaim,
  assertReflectionScoreRequestUpdate,
} from "./reflection-score-request-check.js";
import type {
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestClaimed,
  ReflectionScoreRequestUpdate,
} from "./reflection-score-types.js";

/** The keys of `scoreSample` in memory (#1664): each call is one synchronous step of its caller. */

const keyOf = (row: { readonly tenantId: string; readonly requestKey: string }): string =>
  JSON.stringify([row.tenantId, row.requestKey]);

/** An unfinished erasure of the tenant already passed the rows: nothing is written behind it. */
function refusedIfTenantBlocked(database: InMemoryDatabase, tenantId: string): void {
  if (isStartBlockedInMemory(database, { tenantId })) throw new ErasureInProgressError();
}

/** `claimScoreRequest` in the step the caller holds. */
export function claimedRequestInMemory(
  database: InMemoryDatabase,
  claim: ReflectionScoreRequestClaim,
): ReflectionScoreRequestClaimed {
  assertReflectionScoreRequestClaim(claim);
  refusedIfTenantBlocked(database, claim.tenantId);
  const { reflectionScoreRequests: rows } = database;
  const claimed = reflectionScoreRequestClaimed(rows.get(keyOf(claim)), claim);
  if (!claimed.isClaimed) return claimed;
  const { spendMicros, tokens } = claimed;
  rows.set(keyOf(claim), { ...claim, spendMicros, tokens });
  return claimed;
}

/** `updateScoreRequest` in the step the caller holds. */
export function updatedRequestInMemory(
  database: InMemoryDatabase,
  update: ReflectionScoreRequestUpdate,
): boolean {
  assertReflectionScoreRequestUpdate(update);
  refusedIfTenantBlocked(database, update.tenantId);
  const { reflectionScoreRequests: rows } = database;
  const kept = rows.get(keyOf(update));
  if (kept?.claimId !== update.claimId || kept.report !== undefined) return false;
  const { claimedUntil, spendMicros, tokens, report } = update;
  const expiresAt = kept.expiresAt < claimedUntil ? claimedUntil : kept.expiresAt;
  rows.set(keyOf(update), { ...kept, claimedUntil, expiresAt, spendMicros, tokens, report });
  return true;
}
