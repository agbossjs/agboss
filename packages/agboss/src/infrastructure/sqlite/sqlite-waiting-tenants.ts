import type { DatabaseSync } from "node:sqlite";
import { MAX_TENANT_WEIGHT } from "../../flow/context/tenant-context.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";

/** The tenants with something queued in a SQLite queue (#1616), found by one index seek each, and the sum of their shares. */

// named, not left to the planner: without statistics it takes the index of the claims and sorts every queued row
export const CHILDREN =
  "child_execution_queue f INDEXED BY child_execution_queue_tenants WHERE f.status = 'queued'";
export const ROOTS =
  "root_execution_queue f INDEXED BY root_execution_queue_tenants WHERE f.status = 'queued' AND f.erased = 0";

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
  SELECT 0, n.tenant_id FROM root_execution_queue n WHERE n.rowid = ${seek(ROOTS, "f.tenant_id")}
  UNION ALL
  SELECT 0, n.tenant_id FROM waiting w JOIN root_execution_queue n ON n.rowid =
    ${seek(`${ROOTS} AND f.tenant_id > w.tenant_id`, "f.tenant_id")})`;

/** Of how many waiting tenants on a sum is kept for more than one claim: one claim in `tenants / KEPT_FROM` counts them anew. */
const KEPT_FROM = 64;

/** Counts the tenants with a queued row and adds up their shares: one seek each, one more for `TenantWeighted`. */
function counted(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  isWeighted: boolean,
): { readonly tenants: number; readonly shares: number } {
  const isChild = table === "child_execution_queue";
  const first = seek(
    `${isChild ? `${CHILDREN} AND f.depth = w.depth` : ROOTS} AND f.tenant_id = w.tenant_id`,
    "f.queued_at, f.execution_id",
  );
  const share = isWeighted
    ? `SUM((SELECT MIN(MAX(COALESCE(q.tenant_weight, 1), 1), ${String(MAX_TENANT_WEIGHT)}) FROM ${table} q WHERE q.rowid = ${first}))`
    : "COUNT(*)";
  const row = database
    .prepare(
      `WITH RECURSIVE ${isChild ? WAITING_CHILDREN : WAITING_ROOTS}
       SELECT COUNT(*) AS tenants, ${share} AS shares
       FROM ${isChild ? "(SELECT MAX(depth) AS depth, tenant_id FROM waiting GROUP BY tenant_id)" : "waiting"} w`,
    )
    .get();
  return { tenants: Number(row?.tenants), shares: Number(row?.shares) };
}

/** How many tenants waited in `table` when they were last counted; 0 before the first count. */
export const lastCountOf = (
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
): number =>
  Number(
    database
      .prepare("SELECT MAX(tenants) AS n FROM queue_waiting_shares WHERE queue = ?")
      .get(table)?.n ?? 0,
  );

/**
 * `W` (`waitingShares`): the shares of the tenants with a queued row, each one's by its first row; also of the tenants the claim passes
 * over, at their cap or with rows of another build. Exact at every claim below `2 * KEPT_FROM` tenants. Above, the sum is kept for a
 * 64th as many claims as there are tenants, so it is off by the tenants that left in those claims (one in 64) and by those that came;
 * a claim beside very many waiting tenants then reads none of them. Call it in the claim's transaction.
 */
export function waitingSharesOf(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  { strategy }: Pick<QueueClaimFairness, "strategy">,
): number {
  const isWeighted = strategy === QueueBalancingStrategy.TenantWeighted;
  const key = [table, isWeighted ? 1 : 0] as const;
  const kept = database
    .prepare(
      `UPDATE queue_waiting_shares SET claims_left = claims_left - 1
       WHERE queue = ? AND is_weighted = ? AND claims_left > 0 RETURNING shares`,
    )
    .get(...key);
  if (kept !== undefined) return Number(kept.shares);
  const { tenants, shares } = counted(database, table, isWeighted);
  database
    .prepare(
      "INSERT OR REPLACE INTO queue_waiting_shares (queue, is_weighted, tenants, shares, claims_left) VALUES (?, ?, ?, ?, ?)",
    )
    .run(...key, tenants, shares, Math.max(0, Math.floor(tenants / KEPT_FROM) - 1));
  return shares;
}
