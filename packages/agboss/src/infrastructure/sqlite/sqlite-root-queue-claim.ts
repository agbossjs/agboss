import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { fairRowOf } from "./sqlite-fair-claim.js";
import { waitingSharesOf } from "./sqlite-waiting-tenants.js";
import { eligibleRootSql, rootOf, unreadRootSql } from "./sqlite-root-queue-rows.js";
import { chargedTenant, givenBack } from "./sqlite-tenant-queue-state.js";

/** The claim of the root queue (#1614, #1616) on its table: what it may take, how, who claims and when. */

export interface RootClaim {
  /** What the claiming build may start (#1465 R11). */
  readonly eligibility: RootClaimEligibility | undefined;
  /** What the claimer can read of a payload (#1689). */
  readonly codecs: RootClaimCodecs | undefined;
  /** The tenants' share (#1616); omitted: the longest waiting. */
  readonly fairness: QueueClaimFairness | undefined;
  readonly at: number;
  readonly instanceId: string;
}

/**
 * The longest waiting root the build may start. The index is named, and is in the order of the claim: without statistics the planner takes
 * the one of the claims, whose order has the tenant first, and sorts every queued row.
 */
const oldestSql = (eligible: string): string =>
  `SELECT * FROM root_execution_queue f INDEXED BY root_execution_queue_oldest
   WHERE f.status = 'queued' AND f.erased = 0${eligible} ORDER BY f.queued_at, f.execution_id LIMIT 1`;

/**
 * Claims the root for the instance: the `Queued` row the build may start and the codecs allow, of the tenant the strategy serves
 * (the longest waiting without one), `Running` with the claimer and the time — and its tenant charged for it, in the same
 * transaction. Call it in a transaction (`BEGIN IMMEDIATE`): of two instances on one file exactly one claims a root.
 */
export function claimedRootOf(
  database: DatabaseSync,
  claim: RootClaim,
): QueuedRootExecution | undefined {
  const { fairness, at, instanceId } = claim;
  const build = eligibleRootSql(claim.eligibility);
  const skipped = claim.codecs === undefined ? undefined : unreadRootSql(claim.codecs, "f");
  const eligible = {
    sql: `${build.sql}${skipped === undefined ? "" : ` AND NOT ${skipped.sql}`}`,
    params: [...build.params, ...(skipped?.params ?? [])],
  };
  const row =
    fairness === undefined
      ? database.prepare(oldestSql(eligible.sql)).get(...eligible.params)
      : fairRowOf(database, { table: "root_execution_queue", eligible }, fairness, at);
  if (row === undefined) return undefined;
  const root = rootOf(row);
  const fairCharge = chargedTenant(database, root, fairness, {
    now: at,
    waiting: (asked) => waitingSharesOf(database, "root_execution_queue", asked),
  });
  database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, instance_id = ?, claimed_at = ?,
         is_waiting = NULL, fair_charge = ? WHERE tenant_id = ? AND execution_id = ?`,
    )
    .run(
      ExecutionRecordStatus.Running,
      instanceId,
      at,
      fairCharge ?? null,
      root.tenantId,
      root.executionId,
    );
  return {
    ...root,
    status: ExecutionRecordStatus.Running,
    instanceId,
    claimedAt: new Date(at),
    fairCharge,
  };
}

/** The root of this very claim, `Queued` again and its tenant given back what it was charged; whether it was. Call it in a transaction. */
export function requeuedRoot(
  database: DatabaseSync,
  claim: { readonly tenantId: string; readonly executionId: string; readonly claimedAt: number },
): boolean {
  givenBack(database, "root_execution_queue", claim);
  const { changes } = database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, instance_id = NULL, claimed_at = NULL,
         is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?`,
    )
    .run(
      ExecutionRecordStatus.Queued,
      claim.tenantId,
      claim.executionId,
      ExecutionRecordStatus.Running,
      claim.claimedAt,
    );
  return Number(changes) === 1;
}
