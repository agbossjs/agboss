import type { DatabaseSync } from "node:sqlite";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { ChildClaimEligibility } from "../child-claim.js";
import type { QueuedChildExecution } from "../child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { childOf, eligibleSql } from "./sqlite-child-queue-rows.js";
import { fairRowOf } from "./sqlite-fair-claim.js";
import { waitingSharesOf } from "./sqlite-waiting-tenants.js";
import { chargedTenant } from "./sqlite-tenant-queue-state.js";

/** The general claim of the child queue (#333, #1616) on its table: what it may take, how, who claims and when. */
export interface ChildClaim {
  readonly eligibility: ChildClaimEligibility | undefined;
  /** The tenants' share (#1616); omitted: the deepest, then the longest waiting. */
  readonly fairness: QueueClaimFairness | undefined;
  readonly at: number;
  readonly instanceId: string;
}

/**
 * Claims the child for the instance: the deepest `Queued` row it may continue, of the tenant the strategy serves, `Running` with the
 * claimer and the time — and its tenant charged for it, in the same transaction. Call it in a transaction (`BEGIN IMMEDIATE`): of two
 * instances on one file exactly one claims a child.
 */
export function claimedChildOf(
  database: DatabaseSync,
  claim: ChildClaim,
): QueuedChildExecution | undefined {
  const { fairness, at, instanceId } = claim;
  const build = eligibleSql(claim.eligibility);
  const eligible = {
    sql: ` AND (placement IS NULL OR placement <> ?)
      AND (exclude_instance_id IS NULL OR exclude_instance_id <> ?)${build.sql}`,
    params: [ChildPlacement.IsolatedWorker, instanceId, ...build.params],
  };
  const row =
    fairness === undefined
      ? database
          .prepare(
            `SELECT * FROM child_execution_queue WHERE status = ?${eligible.sql}
             ORDER BY depth DESC, queued_at LIMIT 1`,
          )
          .get(ExecutionRecordStatus.Queued, ...eligible.params)
      : fairRowOf(database, { table: "child_execution_queue", eligible }, fairness, at);
  if (row === undefined) return undefined;
  const child = childOf(row);
  const fairCharge = chargedTenant(database, child, fairness, {
    now: at,
    waiting: (asked) => waitingSharesOf(database, "child_execution_queue", asked),
  });
  database
    .prepare(
      `UPDATE child_execution_queue SET status = ?, instance_id = ?, claimed_at = ?,
         is_waiting = NULL, fair_charge = ? WHERE tenant_id = ? AND execution_id = ?`,
    )
    .run(
      ExecutionRecordStatus.Running,
      instanceId,
      at,
      fairCharge ?? null,
      child.tenantId,
      child.executionId,
    );
  return {
    ...child,
    status: ExecutionRecordStatus.Running,
    instanceId,
    claimedAt: new Date(at),
    fairCharge,
  };
}
