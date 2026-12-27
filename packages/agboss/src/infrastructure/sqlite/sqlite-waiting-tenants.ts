import type { DatabaseSync } from "node:sqlite";
import { MAX_TENANT_WEIGHT } from "../../flow/context/tenant-context.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { ROOT_LEVEL, type QueueClaimFairness, type QueueLevel } from "../tenant-fairness.js";

/** The tenants with live work (no shadow execution, #1665) queued in a SQLite queue (#1616), found by one index seek each, and the sum of their shares. */

// named, not left to the planner: without statistics it takes the index of the claims and sorts every queued row
export const CHILDREN =
  "child_execution_queue f INDEXED BY child_execution_queue_tenants WHERE f.status = 'queued'";
export const ROOTS =
  "root_execution_queue f INDEXED BY root_execution_queue_tenants WHERE f.status = 'queued' AND f.erased = 0 AND f.is_shadow_dry_run IS NOT 1";

/** The first row of `rows` in the order of `order`, its rowid: one seek of the queue's partial index. */
export const seek = (rows: string, order: string): string =>
  `(SELECT f.rowid FROM ${rows} ORDER BY ${order} LIMIT 1)`;

/** `waiting (depth, tenant_id)` of the child queue: each tenant once per depth, from one index entry to the next. */
export const WAITING_CHILDREN = `waiting (depth, tenant_id) AS (
  SELECT n.depth, n.tenant_id FROM child_execution_queue n
    WHERE n.rowid = ${seek(CHILDREN, "f.depth DESC, f.tenant_id")}
  UNION ALL
  SELECT n.depth, n.tenant_id FROM waiting w JOIN child_execution_queue n ON n.rowid = COALESCE(
    ${seek(`${CHILDREN} AND f.depth = w.depth AND f.tenant_id > w.tenant_id`, "f.tenant_id")},
    ${seek(`${CHILDREN} AND f.depth < w.depth`, "f.depth DESC, f.tenant_id")}))`;

/** `waiting (depth, tenant_id)` of the root queue: each tenant once, all of one depth. */
export const WAITING_ROOTS = `waiting (depth, tenant_id) AS (
  SELECT ${String(ROOT_LEVEL.depth)}, n.tenant_id FROM root_execution_queue n WHERE n.rowid = ${seek(ROOTS, "f.tenant_id")}
  UNION ALL
  SELECT ${String(ROOT_LEVEL.depth)}, n.tenant_id FROM waiting w JOIN root_execution_queue n ON n.rowid =
    ${seek(`${ROOTS} AND f.tenant_id > w.tenant_id`, "f.tenant_id")})`;

/** The queued rows of one level. */
const rowsAt = ({ queue, depth }: QueueLevel): string =>
  queue === "root" ? ROOTS : `${CHILDREN} AND f.depth = ${String(depth)}`;

/** Of how many waiting tenants on a sum is kept for more than one claim: one claim in `tenants / KEPT_FROM` counts them anew. */
const KEPT_FROM = 64;

/** Counts the tenants with a row queued at the level and adds up their shares: one seek each, one more for `TenantWeighted`. */
function counted(
  database: DatabaseSync,
  level: QueueLevel,
  isWeighted: boolean,
): { readonly tenants: number; readonly shares: number } {
  const table = `${level.queue}_execution_queue`;
  const rows = rowsAt(level);
  const first = seek(`${rows} AND f.tenant_id = w.tenant_id`, "f.queued_at, f.execution_id");
  const share = isWeighted
    ? `SUM((SELECT MIN(MAX(COALESCE(q.tenant_weight, 1), 1), ${String(MAX_TENANT_WEIGHT)}) FROM ${table} q WHERE q.rowid = ${first}))`
    : "COUNT(*)";
  const row = database
    .prepare(
      `WITH RECURSIVE waiting (tenant_id) AS (
         SELECT n.tenant_id FROM ${table} n WHERE n.rowid = ${seek(rows, "f.tenant_id")}
         UNION ALL
         SELECT n.tenant_id FROM waiting w JOIN ${table} n ON n.rowid =
           ${seek(`${rows} AND f.tenant_id > w.tenant_id`, "f.tenant_id")})
       SELECT COUNT(*) AS tenants, ${share} AS shares FROM waiting w`,
    )
    .get();
  return { tenants: Number(row?.tenants), shares: Number(row?.shares) };
}

/** How many tenants waited at the deepest level of the queue with a row when they were last counted; 0 before the first count. */
export function lastCountOf(database: DatabaseSync, queue: QueueLevel["queue"]): number {
  const depth =
    queue === "root"
      ? String(ROOT_LEVEL.depth)
      : `(SELECT n.depth FROM child_execution_queue n WHERE n.rowid = ${seek(CHILDREN, "f.depth DESC")})`;
  const row = database
    .prepare(
      `SELECT MAX(tenants) AS n FROM queue_waiting_shares WHERE queue = '${queue}' AND depth = ${depth}`,
    )
    .get();
  // Stryker disable next-line OptionalChaining: equivalent: ungrouped SELECT MAX(tenants) always returns one row
  return Number(row?.n ?? 0);
}

/**
 * `W` of a level (`waitingShares`): the shares of the tenants with a row queued at it, each one's by its first row there; also of the
 * tenants the claim passes over, at their cap or with rows of another build. Exact at every claim below `2 * KEPT_FROM` tenants. Above, the
 * sum is kept for a 64th as many claims as there are tenants, so it is off by the tenants that left in those claims and by those that
 * came; a claim beside very many waiting tenants then reads none of them. Call it in the claim's transaction.
 */
export function waitingSharesOf(
  database: DatabaseSync,
  level: QueueLevel,
  { strategy }: Pick<QueueClaimFairness, "strategy">,
): number {
  const isWeighted = strategy === QueueBalancingStrategy.TenantWeighted;
  const key = [level.queue, level.depth, isWeighted ? 1 : 0] as const;
  const kept = database
    .prepare(
      `UPDATE queue_waiting_shares SET claims_left = claims_left - 1
       WHERE queue = ? AND depth = ? AND is_weighted = ? AND claims_left > 0 RETURNING shares`,
    )
    .get(...key);
  if (kept !== undefined) return Number(kept.shares);
  const { tenants, shares } = counted(database, level, isWeighted);
  database
    .prepare(
      "INSERT OR REPLACE INTO queue_waiting_shares (queue, depth, is_weighted, tenants, shares, claims_left) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(...key, tenants, shares, Math.max(0, Math.floor(tenants / KEPT_FROM) - 1));
  return shares;
}
