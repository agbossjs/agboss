import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { eligibleRootSql, rootOf, unreadRootSql } from "./sqlite-root-queue-rows.js";
import { chargedTenant, fairFilterSql, fairOrderSql } from "./sqlite-tenant-queue-state.js";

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
 * Claims the root for the instance: the `Queued` row the build may start and the codecs allow, of the tenant the strategy serves
 * (the longest waiting without one), `Running` with the claimer and the time — and its tenant charged for it, in the same
 * transaction. Call it in a transaction (`BEGIN IMMEDIATE`): of two instances on one file exactly one claims a root.
 */
export function claimedRootOf(
  database: DatabaseSync,
  claim: RootClaim,
): QueuedRootExecution | undefined {
  const { fairness, at, instanceId } = claim;
  const eligible = eligibleRootSql(claim.eligibility);
  const skipped = claim.codecs === undefined ? undefined : unreadRootSql(claim.codecs, "q");
  const fair = fairFilterSql(fairness, "q");
  const order = fairOrderSql(fairness, at, "q", { base: "q.queued_at, q.execution_id" });
  const row = database
    .prepare(
      `SELECT * FROM root_execution_queue q WHERE status = ? AND erased = 0${eligible.sql}${
        skipped === undefined ? "" : ` AND NOT ${skipped.sql}`
      }${fair.sql}${order.sql} LIMIT 1`,
    )
    .get(
      ExecutionRecordStatus.Queued,
      ...eligible.params,
      ...(skipped?.params ?? []),
      ...fair.params,
      ...order.params,
    );
  if (row === undefined) return undefined;
  const root = rootOf(row);
  chargedTenant(database, { tenantId: root.tenantId, weight: root.tenantWeight }, fairness, at);
  database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, instance_id = ?, claimed_at = ?
       WHERE tenant_id = ? AND execution_id = ?`,
    )
    .run(ExecutionRecordStatus.Running, instanceId, at, root.tenantId, root.executionId);
  return { ...root, status: ExecutionRecordStatus.Running, instanceId, claimedAt: new Date(at) };
}
