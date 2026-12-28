import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { ChildDemandRootState, DemandQuery } from "../wake-demand.js";
import { WakeRefusalKind } from "../wake-refusals.js";
import { notRefused } from "./sqlite-wake-refusals.js";

const RootStateRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  has_record: z.string().nullable(),
  bundle: z.string().nullable(),
  status: z.string().nullable(),
  erased_at: z.number().nullable(),
  is_externally_paused: z.number().nullable(),
  hold_reason: z.string().nullable(),
  cancel_requested_at: z.number().nullable(),
  stop_mode: z.string().nullable(),
  is_refused: z.number(),
});

type ParsedRootStateRow = z.infer<typeof RootStateRow>;

const isMovableRow = (row: ParsedRootStateRow): boolean => {
  const isFrozen = row.is_externally_paused === 1 || row.hold_reason !== null;
  const isEnding = row.cancel_requested_at !== null || row.stop_mode !== null;
  return row.erased_at === null && (!isFrozen || isEnding);
};

const matchesWorkflows = (
  bundle: string | null,
  workflows: readonly string[] | undefined,
): boolean => workflows === undefined || (bundle !== null && workflows.includes(bundle));

function rowToRootState(
  tree: ExecutionTree,
  row: ParsedRootStateRow | undefined,
  workflows: readonly string[] | undefined,
): ChildDemandRootState {
  const { tenantId, rootExecutionId } = tree;
  if (row === undefined) {
    return {
      tenantId,
      rootExecutionId,
      acceptsQueuedChildren: workflows === undefined,
      isRunning: false,
    };
  }
  const acceptsQueuedChildren = isMovableRow(row) && matchesWorkflows(row.bundle, workflows);
  return {
    tenantId,
    rootExecutionId,
    acceptsQueuedChildren,
    isRunning:
      acceptsQueuedChildren &&
      // Stryker disable next-line ConditionalExpression: equivalent: row.has_record === null implies row.status is null (not "running")
      row.has_record !== null &&
      row.status === "running" &&
      row.is_refused !== 1,
  };
}

/** `ExecutionRecordRepository.filterChildDemandRoots` at `now` (ms), in one batched statement. */
export function childDemandRootsOf(
  database: DatabaseSync,
  now: number,
  trees: readonly ExecutionTree[],
  query: DemandQuery,
): readonly ChildDemandRootState[] {
  if (trees.length === 0) return [];
  const left = notRefused(
    WakeRefusalKind.Root,
    {
      tenant: "t.tenant_id",
      row: "t.root_execution_id",
      kind: `CASE WHEN (f.cancel_requested_at IS NOT NULL OR f.stop_mode IS NOT NULL)
        OR COALESCE(r.status, '') NOT IN ('running', 'paused') THEN 'ending' ELSE 'root' END`,
    },
    query,
    now,
  );
  // Stryker disable next-line Regex: notRefused always returns SQL starting with " AND NOT EXISTS (" and nowhere else
  const refusedSql = left.sql.replace(/^ AND NOT EXISTS/, "EXISTS");
  const rows = database
    .prepare(
      `SELECT t.tenant_id, t.root_execution_id,
         r.run_id AS has_record, r.bundle, r.status,
         f.erased_at, f.is_externally_paused, f.hold_reason, f.cancel_requested_at, f.stop_mode,
         ${refusedSql} AS is_refused
       FROM (
         SELECT json_extract(value, '$[0]') AS tenant_id, json_extract(value, '$[1]') AS root_execution_id
         FROM json_each(?)
       ) t
       LEFT JOIN terns r ON r.tenant_id = t.tenant_id AND r.run_id = t.root_execution_id
       LEFT JOIN agboss_tree_fences f ON f.tenant_id = t.tenant_id AND f.root_execution_id = t.root_execution_id
       LEFT JOIN execution_leases l ON l.tenant_id = t.tenant_id AND l.root_execution_id = t.root_execution_id`,
    )
    .all(...left.values, JSON.stringify(trees.map((t) => [t.tenantId, t.rootExecutionId])))
    .map((row) => RootStateRow.parse(row));
  const byKey = new Map(rows.map((row) => [`${row.tenant_id}\u0000${row.root_execution_id}`, row]));
  return trees.map((tree) =>
    rowToRootState(
      tree,
      byKey.get(`${tree.tenantId}\u0000${tree.rootExecutionId}`),
      query.workflows,
    ),
  );
}
