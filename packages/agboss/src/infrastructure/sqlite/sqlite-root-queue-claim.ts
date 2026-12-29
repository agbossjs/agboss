import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RefusedRoot, RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import { ROOT_LEVEL, type QueueClaimFairness } from "../tenant-fairness.js";
import { fairRowOf, type FairQueue } from "./sqlite-fair-claim.js";
import { eligibleRootSql, rootOf } from "./sqlite-root-queue-rows.js";
import { passedOverSql } from "./sqlite-root-queue-skips.js";
import { chargedTenant, givenBack } from "./sqlite-tenant-queue-state.js";

/**
 * The shadow (#1665) a claim takes when no live root can be: the longest waiting, by the claimer's filter alone — no tenant's turn, cap or
 * exclusion is asked. `undefined` when none waits.
 */
export const shadowRowOf = (database: DatabaseSync, eligible: FairQueue["eligible"]): unknown =>
  database
    .prepare(
      `SELECT * FROM root_execution_queue f INDEXED BY root_execution_queue_shadows
       WHERE f.status = 'queued' AND f.erased = 0 AND f.is_shadow_dry_run = 1${eligible.sql}
       ORDER BY f.queued_at, f.execution_id LIMIT 1`,
    )
    .get(...eligible.params);

/** The claim of the root queue (#1614, #1616) on its table: what it may take, how, who claims and when. */

export interface RootClaim {
  /** What the claiming build may start (#1465 R11). */
  readonly eligibility: RootClaimEligibility | undefined;
  /** What the claimer can read of a payload (#1689). */
  readonly codecs: RootClaimCodecs | undefined;
  /** The roots this instance cannot run (#1609). */
  readonly refused?: readonly RefusedRoot[] | undefined;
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
   WHERE f.status = 'queued' AND f.erased = 0 AND f.is_shadow_dry_run IS NOT 1${eligible}
   ORDER BY f.queued_at, f.execution_id LIMIT 1`;

/**
 * Claims the root for the instance: the `Queued` row the build may start and the codecs allow, of the tenant the strategy serves
 * (the longest waiting without one) and a shadow only when there is none (#1665), `Running` with the claimer and the time — and its tenant charged for it, in the same
 * transaction. Call it in a transaction (`BEGIN IMMEDIATE`): of two instances on one file exactly one claims a root.
 */
export function claimedRootOf(
  database: DatabaseSync,
  claim: RootClaim,
): QueuedRootExecution | undefined {
  const { fairness, at, instanceId } = claim;
  const build = eligibleRootSql(claim.eligibility);
  const skipped = passedOverSql(claim, "f");
  const eligible = {
    sql: `${build.sql}${skipped.sql}`,
    params: [...build.params, ...skipped.params],
  };
  const live =
    fairness === undefined
      ? database.prepare(oldestSql(eligible.sql)).get(...eligible.params)
      : fairRowOf(database, { table: "root_execution_queue", eligible }, fairness, at);
  // a shadow only when no live root can be claimed, and at no tenant's cost (#1665)
  const row = live ?? shadowRowOf(database, eligible);
  if (row === undefined) return undefined;
  const root = rootOf(row);
  const fairCharge = chargedTenant(database, root, ROOT_LEVEL, { fairness, at });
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
  givenBack(database, ROOT_LEVEL, claim);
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

/** How a running root ended, and when. */
export interface EndOfRoot {
  readonly tenantId: string;
  readonly executionId: string;
  readonly status: ExecutionRecordStatus;
  readonly at: number;
}

/** Whose claim may end the root: the very claim, by its time, or any of the instance. */
export type ClaimedBy =
  | { readonly column: "claimed_at"; readonly value: number }
  | { readonly column: "instance_id"; readonly value: string };

/** The running root ended for the claim that holds it: its place and its charge are its no longer; whether it was that claim's. */
export function endedRoot(database: DatabaseSync, end: EndOfRoot, by: ClaimedBy): boolean {
  const { changes } = database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, ended_at = ?, is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND ${by.column} = ?`,
    )
    .run(
      end.status,
      end.at,
      end.tenantId,
      end.executionId,
      ExecutionRecordStatus.Running,
      by.value,
    );
  return Number(changes) === 1;
}
