import type { DatabaseSync } from "node:sqlite";
import { ChildPlacement } from "../../flow/child-placement.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import {
  SYSTEM_TIME_SQL,
  activeSql,
  tenantFilterSql,
  type SqlPart,
} from "./sqlite-tenant-queue-state.js";

/**
 * The fair claim of the two SQLite queues (#1616), the tenant first and then its row: the tenants with something queued are found by
 * one index seek each, their counts and virtual times are read once, and each one's first eligible row is one more seek — so a claim
 * costs by how many tenants wait, never by how many rows do. The order is the one of `tenant-fairness.ts`.
 */

// named, not left to the planner: without statistics it takes the index of the claims and sorts every queued row
const CHILDREN =
  "child_execution_queue f INDEXED BY child_execution_queue_tenants WHERE f.status = 'queued'";
const ROOTS =
  "root_execution_queue f INDEXED BY root_execution_queue_tenants WHERE f.status = 'queued' AND f.erased = 0";

/** The first row of `rows` in the order of `order`, its rowid: one seek of the queue's partial index. */
const seek = (rows: string, order: string): string =>
  `(SELECT f.rowid FROM ${rows} ORDER BY ${order} LIMIT 1)`;

/** `waiting (depth, tenant_id)` of the child queue: each tenant once per depth, from one index entry to the next. */
const WAITING_CHILDREN = `waiting (depth, tenant_id) AS (
  SELECT n.depth, n.tenant_id FROM child_execution_queue n
    WHERE n.rowid = ${seek(CHILDREN, "f.depth DESC, f.tenant_id")}
  UNION ALL
  SELECT n.depth, n.tenant_id FROM waiting w JOIN child_execution_queue n ON n.rowid = COALESCE(
    ${seek(`${CHILDREN} AND f.depth = w.depth AND f.tenant_id > w.tenant_id`, "f.tenant_id")},
    ${seek(`${CHILDREN} AND f.depth < w.depth`, "f.depth DESC, f.tenant_id")}))`;

/** `waiting (depth, tenant_id)` of the root queue: each tenant once, all of one depth. */
const WAITING_ROOTS = `waiting (depth, tenant_id) AS (
  SELECT 0, n.tenant_id FROM root_execution_queue n WHERE n.rowid = ${seek(ROOTS, "f.tenant_id")}
  UNION ALL
  SELECT 0, n.tenant_id FROM waiting w JOIN root_execution_queue n ON n.rowid =
    ${seek(`${ROOTS} AND f.tenant_id > w.tenant_id`, "f.tenant_id")})`;

/** One of the two queues, and what of its rows (`f`) the claiming build may take: a condition that begins with ` AND`. */
export interface FairQueue {
  readonly table: "child_execution_queue" | "root_execution_queue";
  readonly eligible: { readonly sql: string; readonly params: readonly (string | number | null)[] };
}

/** The common tables of a fair read, up to the first `SELECT`: the waiting tenants, and the active counts when `isCounted`. */
function tablesOf(table: FairQueue["table"], isCounted: boolean, now: number): SqlPart {
  const waiting = table === "child_execution_queue" ? WAITING_CHILDREN : WAITING_ROOTS;
  const active = isCounted
    ? activeSql(now)
    : { sql: "active (tenant_id, n) AS (SELECT NULL, 0 WHERE 0)", params: [] };
  return { sql: `WITH RECURSIVE ${waiting}, ${active.sql}`, params: active.params };
}

/** The strategy's terms of the `ORDER BY`, after the depth and before the base order. */
const STRATEGY_ORDER: Record<QueueBalancingStrategy, string> = {
  [QueueBalancingStrategy.Fifo]: "",
  [QueueBalancingStrategy.TenantRoundRobin]: "start,",
  [QueueBalancingStrategy.TenantWeighted]: "start,",
  [QueueBalancingStrategy.TenantLeastInFlight]: "COALESCE(a.n, 0), start,",
};

/** The row a fair claim takes, as the table keeps it; `undefined` when no tenant may be served. Call it in the claim's transaction. */
export function fairRowOf(
  database: DatabaseSync,
  queue: FairQueue,
  fairness: QueueClaimFairness,
  now: number,
): unknown {
  const { strategy, maxConcurrentPerTenant } = fairness;
  const isCounted =
    maxConcurrentPerTenant !== undefined || strategy === QueueBalancingStrategy.TenantLeastInFlight;
  const tables = tablesOf(queue.table, isCounted, now);
  const isChild = queue.table === "child_execution_queue";
  const own = `${isChild ? `${CHILDREN} AND f.depth = w.depth` : ROOTS} AND f.tenant_id = w.tenant_id`;
  const filter = tenantFilterSql(fairness, "w");
  const chosen = database
    .prepare(
      `${tables.sql}, system (v) AS MATERIALIZED (SELECT ${SYSTEM_TIME_SQL})
       SELECT q.rowid AS id, MAX(COALESCE(s.virtual_time, 0), system.v) AS start
       FROM waiting w CROSS JOIN system
         LEFT JOIN active a ON a.tenant_id = w.tenant_id
         LEFT JOIN tenant_queue_state s ON s.tenant_id = w.tenant_id
         CROSS JOIN ${queue.table} q
       WHERE q.rowid = ${seek(`${own}${queue.eligible.sql}`, "f.queued_at, f.execution_id")}${filter.sql}
       ORDER BY w.depth DESC, ${STRATEGY_ORDER[strategy]} q.queued_at, q.execution_id LIMIT 1`,
    )
    .get(...tables.params, ...queue.eligible.params, ...filter.params);
  if (chosen === undefined) return undefined;
  return database.prepare(`SELECT * FROM ${queue.table} WHERE rowid = ?`).get(chosen.id ?? null);
}

/** Whether a queued row's tenant has room under `fairness`, or a queued child is an isolated worker's, which no cap holds. */
export function hasRowUnderCap(
  database: DatabaseSync,
  table: FairQueue["table"],
  fairness: QueueClaimFairness,
  now: number,
): boolean {
  const tables = tablesOf(table, fairness.maxConcurrentPerTenant !== undefined, now);
  const filter = tenantFilterSql(fairness, "w");
  const hasRoom =
    database
      .prepare(
        `${tables.sql} SELECT 1 FROM waiting w LEFT JOIN active a ON a.tenant_id = w.tenant_id
         WHERE 1${filter.sql} LIMIT 1`,
      )
      .get(...tables.params, ...filter.params) !== undefined;
  if (hasRoom || table === "root_execution_queue") return hasRoom;
  return (
    database
      .prepare(
        `SELECT 1 FROM ${table} INDEXED BY ${table}_isolated WHERE status = 'queued' AND placement = '${ChildPlacement.IsolatedWorker}' LIMIT 1`,
      )
      .get() !== undefined
  );
}
