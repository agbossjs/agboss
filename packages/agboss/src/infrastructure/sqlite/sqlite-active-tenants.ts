import type { DatabaseSync } from "node:sqlite";
import { EXECUTION_LEASE } from "../../app/lease-fence.js";
import type { QueueClaimFairness } from "../tenant-fairness.js";
import type { ActiveTenantsPage } from "../wake-demand.js";
import type { SqlPart } from "./sqlite-tenant-queue-state.js";

/** One queue as the count reads it (`q`): the column of the tree a row belongs to, and which rows are live work (no shadow, #1665). */
interface CountedQueue {
  readonly table: "child_execution_queue" | "root_execution_queue";
  readonly rootColumn: string;
  readonly live: string;
}

const QUEUES: readonly CountedQueue[] = [
  { table: "child_execution_queue", rootColumn: "root_execution_id", live: "" },
  {
    table: "root_execution_queue",
    rootColumn: "execution_id",
    live: "q.is_shadow_dry_run IS NOT 1 AND ",
  },
];

const movedSql = ({ rootColumn, live }: CountedQueue): string =>
  `${live}q.is_waiting IS NOT 1 AND NOT EXISTS (SELECT 1 FROM agboss_tree_fences h
     WHERE h.tenant_id = q.tenant_id AND h.root_execution_id = q.${rootColumn} AND h.hold_reason IS NOT NULL)`;

const claimedSql = (queue: CountedQueue, unleased: string): string =>
  `SELECT q.tenant_id FROM ${queue.table} q INDEXED BY ${queue.table}_running
     LEFT JOIN execution_leases l ON l.tenant_id = q.tenant_id AND l.root_execution_id = q.execution_id
   WHERE q.status = 'running' AND ${movedSql(queue)}
     AND (${unleased}(l.released = 0 AND l.expires_at > ?) OR q.claimed_at > ?)`;

const resumedSql = (queue: CountedQueue): string =>
  `SELECT q.tenant_id FROM execution_leases l INDEXED BY execution_leases_live
     CROSS JOIN ${queue.table} q ON q.tenant_id = l.tenant_id AND q.execution_id = l.root_execution_id
   WHERE l.released = 0 AND l.expires_at > ? AND q.status = 'paused' AND q.ended_at IS NOT NULL AND ${movedSql(queue)}`;

const externalEntries = (
  fairness: Pick<QueueClaimFairness, "externalActiveByTenant">,
): readonly (readonly [string, number])[] =>
  fairness.externalActiveByTenant === undefined
    ? []
    : [...fairness.externalActiveByTenant.entries()].filter(
        ([, count]) => Number.isFinite(count) && count > 0,
      );

/** Common table `active (tenant_id, n)`: each tenant's rows at work in both queues plus `externalActiveByTenant` when split. */
export const activeSql = (
  now: number,
  fairness: Pick<QueueClaimFairness, "areLeasesElsewhere" | "externalActiveByTenant">,
): SqlPart => {
  const { areLeasesElsewhere = false } = fairness;
  const localUnion = QUEUES.flatMap((queue) => [
    claimedSql(queue, areLeasesElsewhere ? "l.tenant_id IS NULL OR " : ""),
    resumedSql(queue),
  ]).join(" UNION ALL ");
  const baseParams = QUEUES.flatMap(() => [now, now - EXECUTION_LEASE, now]);
  const external = externalEntries(fairness);
  if (external.length === 0) {
    return {
      sql: `active (tenant_id, n) AS MATERIALIZED (SELECT tenant_id, COUNT(*) FROM (${localUnion}) GROUP BY tenant_id)`,
      params: baseParams,
    };
  }
  return {
    sql: `active (tenant_id, n) AS MATERIALIZED (
      SELECT tenant_id, SUM(n) FROM (
        SELECT tenant_id, 1 AS n FROM (${localUnion})
        UNION ALL
        SELECT json_extract(value, '$[0]') AS tenant_id, CAST(json_extract(value, '$[1]') AS INTEGER) AS n
        FROM json_each(?)
      ) GROUP BY tenant_id
    )`,
    params: [...baseParams, JSON.stringify(external)],
  };
};

/** Non-zero counts of currently-at-work, non-waiting rows in a single queue table (#1616). */
export function activeCountsOf(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  now: number,
  { areLeasesElsewhere = false }: Pick<QueueClaimFairness, "areLeasesElsewhere"> = {},
): ReadonlyMap<string, number> {
  const live = table === "root_execution_queue" ? "q.is_shadow_dry_run IS NOT 1 AND " : "";
  const rootColumn = table === "child_execution_queue" ? "root_execution_id" : "execution_id";
  const moved = `${live}q.is_waiting IS NOT 1 AND NOT EXISTS (SELECT 1 FROM agboss_tree_fences h
    WHERE h.tenant_id = q.tenant_id AND h.root_execution_id = q.${rootColumn} AND h.hold_reason IS NOT NULL)`;
  const unleased = areLeasesElsewhere ? "l.tenant_id IS NULL OR " : "";
  const rows = database
    .prepare(
      `SELECT tenant_id, COUNT(*) AS n FROM (
         SELECT q.tenant_id FROM ${table} q INDEXED BY ${table}_running
           LEFT JOIN execution_leases l ON l.tenant_id = q.tenant_id AND l.root_execution_id = q.execution_id
         WHERE q.status = 'running' AND ${moved}
           AND (${unleased}(l.released = 0 AND l.expires_at > ?) OR q.claimed_at > ?)
         UNION ALL
         SELECT q.tenant_id FROM execution_leases l INDEXED BY execution_leases_live
           CROSS JOIN ${table} q ON q.tenant_id = l.tenant_id AND q.execution_id = l.root_execution_id
         WHERE l.released = 0 AND l.expires_at > ? AND q.status = 'paused' AND q.ended_at IS NOT NULL AND ${moved}
       ) GROUP BY tenant_id HAVING COUNT(*) > 0`,
    )
    .all(now, now - EXECUTION_LEASE, now);
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(String(row.tenant_id), Number(row.n));
  return counts;
}

/** Distinct tenants with a `Queued` or `Running` row in one queue table, sorted by `tenant_id` via its partial index (#1616). */
export function activeTenantsPageOf(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  page: { readonly limit: number; readonly after?: string | undefined },
): ActiveTenantsPage {
  if (!Number.isInteger(page.limit) || page.limit < 1) return { items: [] };
  const index = `${table}_open_tenants`;
  const afterClause = page.after === undefined ? "" : " AND f.tenant_id > ?";
  const params: (string | number)[] =
    page.after === undefined ? [page.limit + 1] : [page.after, page.limit + 1];
  const live = table === "root_execution_queue" ? " AND f.is_shadow_dry_run IS NOT 1" : "";
  const rows = database
    .prepare(
      `WITH RECURSIVE tenants (tenant_id) AS (
         SELECT n.tenant_id FROM ${table} n
           WHERE n.rowid = (SELECT f.rowid FROM ${table} f INDEXED BY ${index}
             WHERE f.status IN ('queued', 'running')${live}${afterClause}
             ORDER BY f.tenant_id LIMIT 1)
         UNION ALL
         SELECT n.tenant_id FROM tenants t JOIN ${table} n
           ON n.rowid = (SELECT f.rowid FROM ${table} f INDEXED BY ${index}
             WHERE f.status IN ('queued', 'running')${live} AND f.tenant_id > t.tenant_id
             ORDER BY f.tenant_id LIMIT 1)
         LIMIT ?
       )
       SELECT tenant_id FROM tenants`,
    )
    .all(...params);
  const all = rows.map((row) => String(row.tenant_id));
  const items = all.slice(0, page.limit);
  const last = items.at(-1);
  return all.length > page.limit &&
    // Stryker disable next-line ConditionalExpression: all.length > page.limit implies items is non-empty so last is defined
    last !== undefined
    ? { items, nextCursor: last }
    : { items };
}
