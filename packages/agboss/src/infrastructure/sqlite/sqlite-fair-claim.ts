import type { DatabaseSync } from "node:sqlite";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { ROOT_LEVEL, type QueueClaimFairness, type QueueKind } from "../tenant-fairness.js";
import {
  CHILDREN,
  ROOTS,
  WAITING_CHILDREN,
  WAITING_ROOTS,
  lastCountOf,
  seek,
} from "./sqlite-waiting-tenants.js";
import {
  activeSql,
  systemTimeSql,
  tenantFilterSql,
  type SqlPart,
} from "./sqlite-tenant-queue-state.js";

/**
 * The fair claim of the two SQLite queues (#1616), the tenant first and then its row: the tenants with something queued are found by
 * one index seek each, their counts and virtual times are read once, and each one's first eligible row is one more seek — so a claim
 * costs by how many tenants wait, never by how many rows do. The order is the one of `tenant-fairness.ts`.
 */

/** One of the two queues, and what of its rows (`f`) the claiming build may take: a condition that begins with ` AND`. */
export interface FairQueue {
  readonly table: "child_execution_queue" | "root_execution_queue";
  readonly eligible: { readonly sql: string; readonly params: readonly (string | number | null)[] };
}

const kindOf = (table: FairQueue["table"]): QueueKind =>
  table === "child_execution_queue" ? "child" : "root";

/** The join of the state `s` the tenant of `row` has at the row's level, whose depth is the SQL `depth`. */
const stateJoin = (table: FairQueue["table"], row: string, depth: string): string =>
  `LEFT JOIN tenant_queue_state s ON s.tenant_id = ${row}.tenant_id AND s.queue = '${kindOf(table)}' AND s.depth = ${depth}`;

const NONE_ACTIVE: SqlPart = {
  sql: "active (tenant_id, n) AS (SELECT NULL, 0 WHERE 0)",
  params: [],
};

/** The common tables of a fair read, up to the first `SELECT`: the waiting tenants, and the active counts when `isCounted`. */
function tablesOf(
  table: FairQueue["table"],
  fairness: QueueClaimFairness,
  { isCounted, now }: { readonly isCounted: boolean; readonly now: number },
): SqlPart {
  const waiting = table === "child_execution_queue" ? WAITING_CHILDREN : WAITING_ROOTS;
  const active = isCounted ? activeSql(now, fairness) : NONE_ACTIVE;
  return { sql: `WITH RECURSIVE ${waiting}, ${active.sql}`, params: active.params };
}

/** The strategy's terms of the `ORDER BY`, after the depth and before the base order. */
const STRATEGY_ORDER: Record<QueueBalancingStrategy, string> = {
  [QueueBalancingStrategy.Fifo]: "",
  [QueueBalancingStrategy.TenantRoundRobin]: "start,",
  [QueueBalancingStrategy.TenantWeighted]: "start,",
  [QueueBalancingStrategy.TenantLeastInFlight]: "COALESCE(a.n, 0), start,",
};

/** Whether the claim reads the tenants' rows at work: for the cap, or for the order itself. */
const countsOf = ({ strategy, maxConcurrentPerTenant }: QueueClaimFairness): boolean =>
  maxConcurrentPerTenant !== undefined || strategy === QueueBalancingStrategy.TenantLeastInFlight;

/** How many of the queue's first rows are looked at before the waiting tenants are; then an eighth as many as those tenants, when that is more. */
const FRONT = 32;

/** The fair claim's row among the queue's first ones (`frontRowOf`), in two looks: their cost stays a small part of reading every tenant. */
function levelRowOf(
  database: DatabaseSync,
  queue: FairQueue,
  fairness: QueueClaimFairness,
  now: number,
): number | undefined {
  const near = frontRowOf(database, queue, fairness, { now, count: FRONT });
  if (near !== undefined) return near;
  const count = Math.floor(lastCountOf(database, kindOf(queue.table)) / 8);
  return count > FRONT ? frontRowOf(database, queue, fairness, { now, count }) : undefined;
}

/**
 * The fair claim's row when it is among the first of the whole queue: no start is before its level's `V`, so of one depth the longest waiting row
 * whose tenant may start at `V` is the one the order gives. With very many waiting tenants it nearly always is, and none of them is
 * read; `undefined`: not found this way, the whole order decides. Not for `TenantLeastInFlight`, whose order begins with a count.
 */
function frontRowOf(
  database: DatabaseSync,
  queue: FairQueue,
  fairness: QueueClaimFairness,
  { now, count }: { readonly now: number; readonly count: number },
): number | undefined {
  const isChild = queue.table === "child_execution_queue";
  const active = countsOf(fairness) ? activeSql(now, fairness) : NONE_ACTIVE;
  const filter = tenantFilterSql(fairness, "f");
  const depth = isChild ? "f.depth" : String(ROOT_LEVEL.depth);
  const order = `${isChild ? "f.depth DESC, " : ""}f.queued_at, f.execution_id`;
  const rows = database
    .prepare(
      `WITH ${active.sql}, front (id) AS MATERIALIZED (SELECT f.rowid FROM ${queue.table} f INDEXED BY ${queue.table}_oldest
         WHERE f.status = 'queued'${isChild ? "" : " AND f.erased = 0 AND f.is_shadow_dry_run IS NOT 1"} ORDER BY ${order} LIMIT ${String(count)})
       SELECT f.rowid AS id, ${depth} AS depth,
         COALESCE(s.virtual_time, 0) <= ${systemTimeSql(kindOf(queue.table), depth)} AS is_level
       FROM front CROSS JOIN ${queue.table} f ON f.rowid = front.id
         LEFT JOIN active a ON a.tenant_id = f.tenant_id
         ${stateJoin(queue.table, "f", depth)}
       WHERE 1${queue.eligible.sql}${filter.sql} ORDER BY ${order}`,
    )
    .all(...active.params, ...queue.eligible.params, ...filter.params);
  const level = rows.find((row) => row.is_level === 1);
  // Stryker disable next-line OptionalChaining: equivalent: level !== undefined implies rows is non-empty, so rows[0] is defined
  return level !== undefined && level.depth === rows[0]?.depth ? Number(level.id) : undefined;
}

/** The row a fair claim takes, as the table keeps it; `undefined` when no tenant may be served. Call it in the claim's transaction. */
export function fairRowOf(
  database: DatabaseSync,
  queue: FairQueue,
  fairness: QueueClaimFairness,
  now: number,
): unknown {
  const id =
    (hasLevelFront(fairness.strategy) ? levelRowOf(database, queue, fairness, now) : undefined) ??
    orderedRowOf(database, queue, fairness, now);
  if (id === undefined) return undefined;
  return database.prepare(`SELECT * FROM ${queue.table} WHERE rowid = ?`).get(id);
}

/** Whether the order begins with the start (`frontRowOf`); `Fifo` has none. */
const hasLevelFront = (strategy: QueueBalancingStrategy): boolean =>
  strategy === QueueBalancingStrategy.TenantRoundRobin ||
  strategy === QueueBalancingStrategy.TenantWeighted;

/** The row the whole order gives, by its id: every waiting tenant is read. */
export function orderedRowOf(
  database: DatabaseSync,
  queue: FairQueue,
  fairness: QueueClaimFairness,
  now: number,
): number | undefined {
  const tables = tablesOf(queue.table, fairness, { isCounted: countsOf(fairness), now });
  const isChild = queue.table === "child_execution_queue";
  const own = `${isChild ? `${CHILDREN} AND f.depth = w.depth` : ROOTS} AND f.tenant_id = w.tenant_id`;
  const filter = tenantFilterSql(fairness, "w");
  const chosen = database
    .prepare(
      `${tables.sql}, system (depth, v) AS MATERIALIZED (SELECT v.depth, v.virtual_time FROM queue_system_time v WHERE v.queue = '${kindOf(queue.table)}')
       SELECT q.rowid AS id, MAX(COALESCE(s.virtual_time, 0), COALESCE(system.v, 0)) AS start
       FROM waiting w LEFT JOIN system ON system.depth = w.depth
         LEFT JOIN active a ON a.tenant_id = w.tenant_id
         ${stateJoin(queue.table, "w", "w.depth")}
         CROSS JOIN ${queue.table} q
       WHERE q.rowid = ${seek(`${own}${queue.eligible.sql}`, "f.queued_at, f.execution_id")}${filter.sql}
       ORDER BY w.depth DESC, ${STRATEGY_ORDER[fairness.strategy]} q.queued_at, q.execution_id LIMIT 1`,
    )
    .get(...tables.params, ...queue.eligible.params, ...filter.params);
  return chosen === undefined ? undefined : Number(chosen.id);
}

/** Whether a queued child that is `eligible` has a tenant with room under `fairness`: one seek of each tenant and depth that waits. */
export function hasClaimableRow(
  database: DatabaseSync,
  eligible: FairQueue["eligible"],
  fairness: QueueClaimFairness,
  now: number,
): boolean {
  const isCounted = fairness.maxConcurrentPerTenant !== undefined;
  const tables = tablesOf("child_execution_queue", fairness, { isCounted, now });
  const filter = tenantFilterSql(fairness, "w");
  return (
    database
      .prepare(
        `${tables.sql} SELECT 1 FROM waiting w LEFT JOIN active a ON a.tenant_id = w.tenant_id
         WHERE EXISTS (SELECT 1 FROM ${CHILDREN} AND f.depth = w.depth AND f.tenant_id = w.tenant_id${eligible.sql})${filter.sql}
         LIMIT 1`,
      )
      .get(...tables.params, ...eligible.params, ...filter.params) !== undefined
  );
}

/** Whether a queued row's tenant has room under `fairness`. */
export function hasRowUnderCap(
  database: DatabaseSync,
  table: FairQueue["table"],
  fairness: QueueClaimFairness,
  now: number,
): boolean {
  const isCounted = fairness.maxConcurrentPerTenant !== undefined;
  const tables = tablesOf(table, fairness, { isCounted, now });
  const filter = tenantFilterSql(fairness, "w");
  return (
    database
      .prepare(
        `${tables.sql} SELECT 1 FROM waiting w LEFT JOIN active a ON a.tenant_id = w.tenant_id
         WHERE 1${filter.sql} LIMIT 1`,
      )
      .get(...tables.params, ...filter.params) !== undefined
  );
}
