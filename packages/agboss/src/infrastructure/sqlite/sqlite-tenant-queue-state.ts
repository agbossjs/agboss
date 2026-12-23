import type { DatabaseSync } from "node:sqlite";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import {
  FIRST_UNCAPPED_DEPTH,
  VIRTUAL_TIME_STEP,
  chargedWeightOf,
  keepsVirtualTime,
  type QueueClaimFairness,
} from "../tenant-fairness.js";

/**
 * The fair claim of the two SQLite queues (#1616): the filter and the order a claim adds to its one `SELECT`, and the charge it
 * writes in the same `BEGIN IMMEDIATE` transaction. The order is the one of `tenant-fairness.ts`, in SQL: the deepest first, the
 * tenant's `MAX(virtual_time, now)`, the longest waiting. A tenant's running rows are counted live from both queues' tables —
 * never a counter — so a claimer that died leaves no place leaked once its row ends or is queued again.
 */

const { Running } = ExecutionRecordStatus;

/** A condition (with its parameters) or an order term. */
export interface SqlPart {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

/** How many rows of the tenant of `alias` are `Running`, in the child queue and in the root queue. */
const runningOf = (alias: string): string =>
  `((SELECT COUNT(*) FROM child_execution_queue c WHERE c.tenant_id = ${alias}.tenant_id AND c.status = '${Running}')
    + (SELECT COUNT(*) FROM root_execution_queue r WHERE r.tenant_id = ${alias}.tenant_id AND r.status = '${Running}'))`;

/** The tenant's virtual start: its stored virtual time, never before `now` (an idle tenant has no credit). */
const startOf = (alias: string): string =>
  `MAX(COALESCE((SELECT s.virtual_time FROM tenant_queue_state s WHERE s.tenant_id = ${alias}.tenant_id), 0), ?)`;

/** The condition that keeps a claim to the tenants that may be claimed: not excluded here, under the cap. */
export function fairFilterSql(
  fairness: QueueClaimFairness | undefined,
  alias: string,
  /** The column of the row's depth: a child of `FIRST_UNCAPPED_DEPTH` or more is not held by the cap; none for the roots. */
  depth?: string,
): SqlPart {
  if (fairness === undefined) return { sql: "", params: [] };
  const excluded = fairness.excludeTenantIds ?? [];
  const parts: SqlPart[] = [
    ...(excluded.length === 0
      ? []
      : [
          {
            sql: ` AND ${alias}.tenant_id NOT IN (SELECT value FROM json_each(?))`,
            params: [JSON.stringify(excluded)],
          },
        ]),
    ...(fairness.maxConcurrentPerTenant === undefined
      ? []
      : [
          {
            sql: ` AND (${depth === undefined ? "" : `${depth} >= ${String(FIRST_UNCAPPED_DEPTH)} OR `}${runningOf(alias)} < ?)`,
            params: [fairness.maxConcurrentPerTenant],
          },
        ]),
  ];
  return {
    sql: parts.map((part) => part.sql).join(""),
    params: parts.flatMap((part) => part.params),
  };
}

/**
 * The `ORDER BY` of a claim: `depthTerm` (the child queue's `q.depth DESC`, none for the roots), then the strategy's terms, then
 * `base` — the order of 0.1.3 (`q.queued_at`, …), which also decides every tie.
 */
export function fairOrderSql(
  fairness: QueueClaimFairness | undefined,
  now: number,
  alias: string,
  parts: { readonly depth?: string; readonly base: string },
): SqlPart {
  const depth = parts.depth === undefined ? [] : [{ sql: parts.depth, params: [] as number[] }];
  const strategy = fairness?.strategy ?? QueueBalancingStrategy.Fifo;
  const terms: SqlPart[] = [
    ...depth,
    ...(strategy === QueueBalancingStrategy.TenantLeastInFlight
      ? [{ sql: `${runningOf(alias)} ASC`, params: [] }]
      : []),
    ...(strategy === QueueBalancingStrategy.Fifo
      ? []
      : [{ sql: `${startOf(alias)} ASC`, params: [now] }]),
    { sql: parts.base, params: [] },
  ];
  return {
    sql: ` ORDER BY ${terms.map((term) => term.sql).join(", ")}`,
    params: terms.flatMap((term) => term.params),
  };
}

/**
 * The claim charged to its tenant: `virtual_time = MAX(virtual_time, now) + 1000 / weight`, `claimed_total` one more — only for a
 * strategy that keeps a virtual time. Call it in the claim's transaction, for the row it takes and for none it skips.
 */
export function chargedTenant(
  database: DatabaseSync,
  claimed: { readonly tenantId: string; readonly weight: number | undefined },
  fairness: QueueClaimFairness | undefined,
  now: number,
): void {
  if (fairness === undefined || !keepsVirtualTime(fairness)) return;
  const step = VIRTUAL_TIME_STEP / chargedWeightOf(fairness.strategy, claimed.weight);
  database
    .prepare(
      `INSERT INTO tenant_queue_state (tenant_id, virtual_time, claimed_total, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET virtual_time = MAX(virtual_time, ?) + ?,
         claimed_total = claimed_total + 1, updated_at = ?`,
    )
    .run(claimed.tenantId, now + step, now, now, step, now);
}

/** How many tenants have a `Queued` or `Running` row in either queue. */
export function activeTenantCount(database: DatabaseSync): number {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS tenants FROM (
         SELECT tenant_id FROM child_execution_queue WHERE status IN (?, ?)
         UNION SELECT tenant_id FROM root_execution_queue WHERE status IN (?, ?))`,
    )
    .get(ExecutionRecordStatus.Queued, Running, ExecutionRecordStatus.Queued, Running);
  return Number((row as { tenants: number | bigint } | undefined)?.tenants ?? 0);
}
