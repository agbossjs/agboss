import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { WakeRefusalKind } from "../wake-refusals.js";
import type { ChildDemandByRootPage, DemandQuery, RootChildDemandSummary } from "../wake-demand.js";
import { FREE, MIRRORED } from "./sqlite-wake-clauses.js";
import { notRefused } from "./sqlite-wake-refusals.js";
export { childDemandRootsOf } from "./sqlite-split-demand-roots.js";

const DemandRootRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  queued: z.number(),
  running_count: z.number(),
  oldest_queued_at: z.number().nullable(),
});

const RunningIdRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  execution_id: z.string(),
});

const splitDemandCursor = (after: string | undefined): readonly [string, string] | undefined => {
  if (after === undefined) return undefined;
  const sep = after.indexOf("\u0000");
  return sep === -1 ? undefined : [after.slice(0, sep), after.slice(sep + 1)];
};

const DEFAULT_MAX_RUNNING_IDS = 1_000;

function runningIdsByRoot(
  database: DatabaseSync,
  now: number,
  roots: readonly { readonly tenant_id: string; readonly root_execution_id: string }[],
  buildId: string | undefined,
  maxRunningIds: number,
): { readonly byKey: Map<string, string[]>; readonly isTruncated: boolean } {
  const byKey = new Map<string, string[]>();
  if (roots.length === 0) return { byKey, isTruncated: false };
  const buildSql = buildId === undefined ? "" : " AND c.build_id = ?";
  const rows = database
    .prepare(
      `SELECT c.tenant_id, c.root_execution_id, c.execution_id
       FROM child_execution_queue c
       LEFT JOIN execution_leases l ON l.tenant_id = c.tenant_id AND l.root_execution_id = c.execution_id
       WHERE c.status = 'running' AND (${FREE} OR ${MIRRORED})${buildSql}
         AND (c.tenant_id, c.root_execution_id) IN (
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
         )
       ORDER BY c.tenant_id, c.root_execution_id, c.execution_id
       LIMIT ?`,
    )
    .all(
      now,
      ...(buildId === undefined ? [] : [buildId]),
      JSON.stringify(roots.map((r) => [r.tenant_id, r.root_execution_id])),
      maxRunningIds + 1,
    )
    .map((row) => RunningIdRow.parse(row));
  const isTruncated = rows.length > maxRunningIds;
  for (const row of rows.slice(0, maxRunningIds)) {
    const key = `${row.tenant_id}\u0000${row.root_execution_id}`;
    const list = byKey.get(key) ?? [];
    list.push(row.execution_id);
    byKey.set(key, list);
  }
  return { byKey, isTruncated };
}

function queryDemandRoots(
  database: DatabaseSync,
  now: number,
  query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
  page: { readonly limit: number; readonly after?: string | undefined },
): z.infer<typeof DemandRootRow>[] {
  const queuedRefused = notRefused(
    WakeRefusalKind.QueuedChild,
    { tenant: "c.tenant_id", row: "c.execution_id" },
    query,
    now,
  );
  const buildSql = query.buildId === undefined ? "" : " AND c.build_id = ?";
  const cursor = splitDemandCursor(page.after);
  const afterSql = cursor === undefined ? "" : " AND (c.tenant_id, c.root_execution_id) > (?, ?)";
  const params: SQLInputValue[] = [
    ...queuedRefused.values,
    now,
    ...queuedRefused.values,
    ...(query.buildId === undefined ? [] : [query.buildId]),
    ...(cursor === undefined ? [] : [cursor[0], cursor[1]]),
    page.limit + 1,
  ];
  return database
    .prepare(
      `SELECT c.tenant_id, c.root_execution_id,
         COALESCE(SUM(c.status = 'queued'${queuedRefused.sql}), 0) AS queued,
         COALESCE(SUM(c.status = 'running' AND (${FREE} OR ${MIRRORED})), 0) AS running_count,
         MIN(CASE WHEN c.status = 'queued'${queuedRefused.sql} THEN c.queued_at END) AS oldest_queued_at
       FROM child_execution_queue c INDEXED BY child_execution_queue_demand_roots
         LEFT JOIN execution_leases l ON l.tenant_id = c.tenant_id AND l.root_execution_id = c.execution_id
       WHERE c.status IN ('queued', 'running')${buildSql}${afterSql}
       GROUP BY c.tenant_id, c.root_execution_id
       HAVING queued > 0 OR running_count > 0
       ORDER BY c.tenant_id, c.root_execution_id
       LIMIT ?`,
    )
    .all(...params)
    .map((row) => DemandRootRow.parse(row));
}

/** `ChildExecutionQueueRepository.listDemandByRoot` at `now` (ms), ordered by `(tenant_id, root_execution_id)` using its partial index. */
export function childDemandByRootOf(
  database: DatabaseSync,
  now: number,
  query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
  page: {
    readonly limit: number;
    readonly after?: string | undefined;
    readonly maxRunningIds?: number | undefined;
  },
): ChildDemandByRootPage {
  if (!Number.isInteger(page.limit) || page.limit < 1) return { items: [] };
  const rows = queryDemandRoots(database, now, query, page);
  const slice = rows.slice(0, page.limit);
  const running = runningIdsByRoot(
    database,
    now,
    slice.filter((row) => row.running_count > 0),
    query.buildId,
    page.maxRunningIds ?? DEFAULT_MAX_RUNNING_IDS,
  );
  const items: RootChildDemandSummary[] = slice.map((row) => ({
    tenantId: row.tenant_id,
    rootExecutionId: row.root_execution_id,
    queued: row.queued,
    runningExecutionIds: running.byKey.get(`${row.tenant_id}\u0000${row.root_execution_id}`) ?? [],
    ...(row.oldest_queued_at === null ? {} : { oldestQueuedAt: new Date(row.oldest_queued_at) }),
  }));
  const last = slice.at(-1);
  return {
    items,
    ...(rows.length > page.limit &&
    // Stryker disable next-line ConditionalExpression: rows.length > page.limit implies items is non-empty so last is defined
    last !== undefined
      ? { nextCursor: `${last.tenant_id}\u0000${last.root_execution_id}` }
      : {}),
    ...(running.isTruncated ? { isTruncated: true } : {}),
  };
}
