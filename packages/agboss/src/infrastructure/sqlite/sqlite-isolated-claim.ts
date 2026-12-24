import type { DatabaseSync } from "node:sqlite";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { ChildClaimEligibility } from "../child-claim.js";
import type { QueuedChildExecution } from "../child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import { childOf, eligibleSql } from "./sqlite-child-queue-rows.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import { fairIsolatedRows, hasPlace } from "./sqlite-fair-isolated.js";
import { chargedTenant } from "./sqlite-tenant-queue-state.js";
import { waitingSharesOf } from "./sqlite-waiting-tenants.js";
import type { SqliteConnection } from "./sqlite-connection.js";

/** The queued `IsolatedWorker` rows and their targeted claim (#1286b), on the child queue's table. */

/** The `Queued` `IsolatedWorker` children, the deepest first, then the longest waiting; with `fairness` those that may run now, in turn. */
export function queuedIsolatedOf(
  database: DatabaseSync,
  limit: number,
  { eligibility, fairness, at }: Pick<IsolatedClaim, "eligibility" | "fairness" | "at">,
): readonly QueuedChildExecution[] {
  const eligible = eligibleSql(eligibility);
  if (fairness !== undefined)
    return fairIsolatedRows(database, eligible, fairness, { now: at, limit }).map(childOf);
  const rows = database
    .prepare(
      `SELECT * FROM child_execution_queue WHERE status = ? AND placement = ?${eligible.sql}
       ORDER BY depth DESC, queued_at LIMIT ?`,
    )
    .all(ExecutionRecordStatus.Queued, ChildPlacement.IsolatedWorker, ...eligible.params, limit);
  return rows.map(childOf);
}

/** Who claims which child, and when. */
export interface IsolatedClaim {
  readonly tenantId: string;
  readonly executionId: string;
  readonly instanceId: string;
  readonly at: number;
  /** What the claiming build may continue (#1465); omitted: any. */
  readonly eligibility?: ChildClaimEligibility | undefined;
  /** The tenants' share (#1616); omitted: no cap and no charge. */
  readonly fairness?: QueueClaimFairness | undefined;
}

/** Claims the child for the instance when it is `Queued` and `IsolatedWorker` and its tenant has a place, charged for it; call it in a transaction. */
export function isolatedClaimOf(
  connection: SqliteConnection,
  claim: IsolatedClaim,
): QueuedChildExecution | undefined {
  const { database } = connection;
  const { tenantId, executionId, fairness, at } = claim;
  if (fairness !== undefined && !hasPlace(database, tenantId, fairness, at)) return undefined;
  const eligible = eligibleSql(claim.eligibility);
  const row = database
    .prepare(
      `SELECT * FROM child_execution_queue
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND placement = ?${eligible.sql}`,
    )
    .get(
      tenantId,
      executionId,
      ExecutionRecordStatus.Queued,
      ChildPlacement.IsolatedWorker,
      ...eligible.params,
    );
  if (row === undefined) return undefined;
  const child = childOf(row);
  // charged while the row is still queued: its tenant is one of those that wait (`waitingSharesOf`)
  const fairCharge = chargedTenant(database, child, fairness, {
    now: at,
    waiting: (asked) => waitingSharesOf(database, "child_execution_queue", asked),
  });
  const claimed = database
    .prepare(
      `UPDATE child_execution_queue SET status = ?, instance_id = ?, claimed_at = ?, is_waiting = NULL, fair_charge = ?
       WHERE tenant_id = ? AND execution_id = ? RETURNING *`,
    )
    .get(
      ExecutionRecordStatus.Running,
      claim.instanceId,
      at,
      fairCharge ?? null,
      tenantId,
      executionId,
    );
  return { ...childOf(claimed), fairCharge };
}
