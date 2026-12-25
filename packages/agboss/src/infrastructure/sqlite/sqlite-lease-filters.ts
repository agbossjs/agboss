import type { DatabaseSync } from "node:sqlite";
import { CLUSTER_LEASE_EXPIRY } from "../cluster-lease-types.js";
import type { ExecutionTree } from "../execution-tree.repository.js";

const BATCH_SQL = `SELECT l.tenant_id, l.root_execution_id FROM (
  SELECT json_extract(value, '$[0]') AS tenant_id, json_extract(value, '$[1]') AS root_execution_id
  FROM json_each(?)
) t
JOIN execution_leases l ON l.tenant_id = t.tenant_id AND l.root_execution_id = t.root_execution_id`;

const keySetOf = (rows: readonly Record<string, unknown>[]): ReadonlySet<string> =>
  new Set(rows.map((r) => `${String(r.tenant_id)}\u0000${String(r.root_execution_id)}`));

/** Keys of `trees` with a live non-mirrored lease at `now` (ms). */
export function liveLeasesOn(
  database: DatabaseSync,
  now: number,
  trees: readonly ExecutionTree[],
): ReadonlySet<string> {
  if (trees.length === 0) return new Set();
  const rows = database
    .prepare(`${BATCH_SQL} WHERE l.released = 0 AND l.expires_at > ? AND l.expires_at <> ?`)
    .all(
      JSON.stringify(trees.map((t) => [t.tenantId, t.rootExecutionId])),
      now,
      CLUSTER_LEASE_EXPIRY.getTime(),
    );
  return keySetOf(rows);
}

/** Keys of `trees` whose lease is retired (`released = 3`). */
export function retiredLeasesOn(
  database: DatabaseSync,
  trees: readonly ExecutionTree[],
): ReadonlySet<string> {
  if (trees.length === 0) return new Set();
  const rows = database
    .prepare(`${BATCH_SQL} WHERE l.released = 3`)
    .all(JSON.stringify(trees.map((t) => [t.tenantId, t.rootExecutionId])));
  return keySetOf(rows);
}
