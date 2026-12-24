import type { DatabaseSync } from "node:sqlite";
import { MAX_TENANT_WEIGHT } from "../../flow/context/tenant-context.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { CLAIM_CHARGE, type QueueClaimFairness } from "../tenant-fairness.js";
import {
  activeSql,
  systemTimeSql,
  tenantFilterSql,
  type SqlPart,
} from "./sqlite-tenant-queue-state.js";

/**
 * The tenants' share of the `IsolatedWorker` children (#1616): whether the one child a fork claims by its id has a place, and which of the
 * queued ones a supervisor may start a process for. Their backlog is processes to start, so the read orders all of it.
 */

/** Whether a row of the tenant may be claimed now: not excluded, and with room under the cap. Call it in the claim's transaction. */
export function hasPlace(
  database: DatabaseSync,
  tenantId: string,
  fairness: QueueClaimFairness,
  now: number,
): boolean {
  const active = activeSql(now, fairness);
  const filter = tenantFilterSql(fairness, "w");
  return (
    database
      .prepare(
        `WITH ${active.sql} SELECT 1 FROM (SELECT ? AS tenant_id) w LEFT JOIN active a ON a.tenant_id = w.tenant_id
         WHERE 1${filter.sql}`,
      )
      .get(...active.params, tenantId, ...filter.params) !== undefined
  );
}

/** What a queued row's claim would cost its tenant (`chargeOf`). */
const chargeSql = (strategy: QueueBalancingStrategy): string =>
  strategy === QueueBalancingStrategy.TenantWeighted
    ? `ROUND(${String(CLAIM_CHARGE)}.0 / MIN(MAX(COALESCE(f.tenant_weight, 1), 1), ${String(MAX_TENANT_WEIGHT)}))`
    : String(CLAIM_CHARGE);

/** Where a row's claim would start: after its tenant's rows before it at its depth (`r.owed`) were charged. */
const START = `MAX(COALESCE(s.virtual_time, 0), ${systemTimeSql("child", "r.depth")}) + r.owed`;

const TURN_ORDER: Record<QueueBalancingStrategy, string> = {
  [QueueBalancingStrategy.Fifo]: "",
  [QueueBalancingStrategy.TenantRoundRobin]: `${START},`,
  [QueueBalancingStrategy.TenantWeighted]: `${START},`,
  [QueueBalancingStrategy.TenantLeastInFlight]: `COALESCE(a.n, 0) + r.ahead, ${START},`,
};

/** The first `limit` isolated children that may run now, in the order of their turns (`fairlyRanked`), as the table keeps them. */
export function fairIsolatedRows(
  database: DatabaseSync,
  eligible: SqlPart,
  fairness: QueueClaimFairness,
  read: { readonly now: number; readonly limit: number },
): readonly unknown[] {
  const { strategy, maxConcurrentPerTenant } = fairness;
  const active = activeSql(read.now, fairness);
  const filter = tenantFilterSql({ ...fairness, maxConcurrentPerTenant: undefined }, "r");
  const room: SqlPart =
    maxConcurrentPerTenant === undefined
      ? { sql: "", params: [] }
      : { sql: " AND COALESCE(a.n, 0) + r.ahead < ?", params: [maxConcurrentPerTenant] };
  return database
    .prepare(
      `WITH ${active.sql},
       ranked AS (
         SELECT f.rowid AS id, f.tenant_id, f.depth, f.queued_at, f.execution_id,
           ROW_NUMBER() OVER turns - 1 AS ahead,
           SUM(${chargeSql(strategy)}) OVER (level ROWS UNBOUNDED PRECEDING) - ${chargeSql(strategy)} AS owed
         FROM child_execution_queue f INDEXED BY child_execution_queue_isolated
         WHERE f.status = 'queued' AND f.placement = '${ChildPlacement.IsolatedWorker}'${eligible.sql}
         WINDOW turns AS (PARTITION BY f.tenant_id ORDER BY f.depth DESC, f.queued_at, f.execution_id),
           level AS (PARTITION BY f.tenant_id, f.depth ORDER BY f.queued_at, f.execution_id))
       SELECT q.* FROM ranked r
         LEFT JOIN active a ON a.tenant_id = r.tenant_id
         LEFT JOIN tenant_queue_state s ON s.tenant_id = r.tenant_id AND s.queue = 'child' AND s.depth = r.depth
         CROSS JOIN child_execution_queue q
       WHERE q.rowid = r.id${filter.sql}${room.sql}
       ORDER BY r.depth DESC, ${TURN_ORDER[strategy]} r.queued_at, r.execution_id LIMIT ?`,
    )
    .all(...active.params, ...eligible.params, ...filter.params, ...room.params, read.limit);
}
