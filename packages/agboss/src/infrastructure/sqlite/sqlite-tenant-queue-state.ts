import type { DatabaseSync } from "node:sqlite";
import { EXECUTION_LEASE } from "../../app/lease-fence.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import {
  advancedTime,
  chargeOf,
  chargedState,
  keepsVirtualTime,
  virtualStartOf,
  type QueueClaimFairness,
} from "../tenant-fairness.js";

/**
 * What the two SQLite queues read and write of a tenant for the fair claim (#1616): its rows at work, counted live from both queues'
 * tables — never a counter, so a claimer that died leaves no place leaked — and its virtual time, charged in the claim's own
 * `BEGIN IMMEDIATE` transaction and given back in the requeue's.
 */

const { Queued, Running } = ExecutionRecordStatus;

/** A condition, an order term or a common table (with its parameters, in the order of its placeholders). */
export interface SqlPart {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

/** The two queues as the count reads them (`q`), and the column of the tree a row belongs to. */
const QUEUES = [
  ["child_execution_queue", "root_execution_id"],
  ["root_execution_queue", "execution_id"],
] as const;

/** That the row `q` neither waits for its children nor belongs to a tree a framework hold froze. */
const movedSql = (rootColumn: string): string =>
  `q.is_waiting IS NOT 1 AND NOT EXISTS (SELECT 1 FROM agboss_tree_fences h
     WHERE h.tenant_id = q.tenant_id AND h.root_execution_id = q.${rootColumn} AND h.hold_reason IS NOT NULL)`;

/** The claimed rows at work: `?` now, `?` a lease's length ago. */
const claimedSql = (table: string, rootColumn: string, unleased: string): string =>
  `SELECT q.tenant_id FROM ${table} q INDEXED BY ${table}_running
     LEFT JOIN execution_leases l ON l.tenant_id = q.tenant_id AND l.root_execution_id = q.execution_id
   WHERE q.status = 'running' AND ${movedSql(rootColumn)}
     AND (${unleased}(l.released = 0 AND l.expires_at > ?) OR q.claimed_at > ?)`;

/** The paused rows an answer resumed, found by the live leases (`?` now): the many that rest are never read. */
const resumedSql = (table: string, rootColumn: string): string =>
  `SELECT q.tenant_id FROM execution_leases l INDEXED BY execution_leases_live
     CROSS JOIN ${table} q ON q.tenant_id = l.tenant_id AND q.execution_id = l.root_execution_id
   WHERE l.released = 0 AND l.expires_at > ? AND q.status = 'paused' AND ${movedSql(rootColumn)}`;

/**
 * The common table `active (tenant_id, n)`: each tenant's rows at work in both queues. A row is at work while its lease lives — a
 * claimed one, or a paused one an answer resumed —; a claimed one also for a lease's length after its claim (its worker has yet to
 * take the lease) and, with `areLeasesElsewhere`, while no lease row speaks of it.
 */
export const activeSql = (
  now: number,
  { areLeasesElsewhere = false }: Pick<QueueClaimFairness, "areLeasesElsewhere">,
): SqlPart => ({
  sql: `active (tenant_id, n) AS MATERIALIZED (SELECT tenant_id, COUNT(*) FROM (${QUEUES.flatMap(
    ([table, rootColumn]) => [
      claimedSql(table, rootColumn, areLeasesElsewhere ? "l.tenant_id IS NULL OR " : ""),
      resumedSql(table, rootColumn),
    ],
  ).join(" UNION ALL ")}) GROUP BY tenant_id)`,
  params: QUEUES.flatMap(() => [now, now - EXECUTION_LEASE, now]),
});

/** The system's virtual time `V`, 0 before the first charged claim. */
export const SYSTEM_TIME_SQL = "COALESCE((SELECT virtual_time FROM queue_system_time), 0)";

/** The condition that a claim may take a row of the tenant of `alias`: not excluded here, and room under the cap (`active a` joined). */
export function tenantFilterSql(fairness: QueueClaimFairness, alias: string): SqlPart {
  const excluded = fairness.excludeTenantIds ?? [];
  const cap = fairness.maxConcurrentPerTenant;
  const parts: readonly SqlPart[] = [
    ...(excluded.length === 0
      ? []
      : [
          {
            sql: ` AND ${alias}.tenant_id NOT IN (SELECT value FROM json_each(?))`,
            params: [JSON.stringify(excluded)],
          },
        ]),
    ...(cap === undefined ? [] : [{ sql: " AND COALESCE(a.n, 0) < ?", params: [cap] }]),
  ];
  return {
    sql: parts.map((part) => part.sql).join(""),
    params: parts.flatMap((part) => part.params),
  };
}

/** One number of the one row `sql` answers; 0 when it answers none. */
const numberOf = (database: DatabaseSync, sql: string, ...params: string[]): number =>
  Number(Object.values(database.prepare(sql).get(...params) ?? {})[0] ?? 0);

/**
 * The claim charged to its tenant (`chargedState`): its next one starts the charge later, and the system's virtual
 * time moves on (`advancedTime`; `waiting` reads the shares of the tenants that wait, the claimed row still queued) — only for a strategy that keeps a virtual time. What it was charged, to keep on the claimed row; `undefined` for nothing.
 * Call it in the claim's transaction, for the row it takes and for none it skips.
 */
export function chargedTenant(
  database: DatabaseSync,
  claimed: { readonly tenantId: string; readonly tenantWeight?: number | undefined },
  fairness: QueueClaimFairness | undefined,
  {
    now,
    waiting,
  }: { readonly now: number; readonly waiting: (fairness: QueueClaimFairness) => number },
): number | undefined {
  if (fairness === undefined || !keepsVirtualTime(fairness)) return undefined;
  const { tenantId } = claimed;
  const charge = chargeOf(fairness.strategy, claimed.tenantWeight);
  const virtualTime = numberOf(
    database,
    "SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = ?",
    tenantId,
  );
  const systemTime = numberOf(database, `SELECT ${SYSTEM_TIME_SQL}`);
  const at = new Date(now);
  const stored = { virtualTime, claimedTotal: 0, updatedAt: at };
  const next = chargedState(stored, systemTime, charge, at);
  database
    .prepare("INSERT OR REPLACE INTO queue_system_time (id, virtual_time) VALUES (1, ?)")
    .run(advancedTime(systemTime, virtualStartOf(stored, systemTime), waiting(fairness)));
  database
    .prepare(
      `INSERT INTO tenant_queue_state (tenant_id, virtual_time, claimed_total, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET virtual_time = excluded.virtual_time,
         claimed_total = claimed_total + 1, updated_at = excluded.updated_at`,
    )
    .run(tenantId, next.virtualTime, now);
  return charge;
}

/** The claim of `table`'s row is put back: its tenant gets back what the row says it was charged. Call it before the row is queued, in its transaction. */
export function givenBack(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  claim: { readonly tenantId: string; readonly executionId: string; readonly claimedAt: number },
): void {
  const { tenantId, executionId, claimedAt } = claim;
  database
    .prepare(
      `UPDATE tenant_queue_state SET virtual_time = virtual_time - COALESCE((SELECT fair_charge FROM ${table}
         WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?), 0)
       WHERE tenant_id = ?`,
    )
    .run(tenantId, executionId, Running, claimedAt, tenantId);
}

/** The states that say nothing any more, removed (`prunedTenantStates`): untouched since `cutoff`, and not ahead of the system's virtual time. */
export function prunedStates(database: DatabaseSync, cutoff: number): void {
  database
    .prepare(
      `DELETE FROM tenant_queue_state WHERE updated_at < ? AND virtual_time <= ${SYSTEM_TIME_SQL}`,
    )
    .run(cutoff);
}

/**
 * Marks the claimed (or resumed) row of `table` as waiting for its remote children, or at work again; whether it did. Not for a holder
 * the row or its lease has moved on from: a mark under a later token stands, and a released lease's holder waits for nothing.
 */
export function markedWaiting(
  database: DatabaseSync,
  table: "child_execution_queue" | "root_execution_queue",
  row: {
    readonly tenantId: string;
    readonly executionId: string;
    readonly isWaiting: boolean;
    readonly leaseToken: number;
  },
): boolean {
  const { changes } = database
    .prepare(
      `UPDATE ${table} AS q SET is_waiting = ?, waiting_token = ?
       WHERE tenant_id = ? AND execution_id = ? AND status IN (?, ?) AND COALESCE(waiting_token, 0) <= ?
         AND NOT EXISTS (SELECT 1 FROM execution_leases l
           WHERE l.tenant_id = q.tenant_id AND l.root_execution_id = q.execution_id
             AND (l.lease_epoch > ? OR (? AND l.released <> 0)))`,
    )
    .run(
      row.isWaiting ? 1 : null,
      row.leaseToken,
      row.tenantId,
      row.executionId,
      Running,
      ExecutionRecordStatus.Paused,
      row.leaseToken,
      row.leaseToken,
      row.isWaiting ? 1 : 0,
    );
  return Number(changes) === 1;
}

/** How many tenants have a `Queued` or `Running` row in either queue. */
export const activeTenantCount = (database: DatabaseSync): number =>
  numberOf(
    database,
    `SELECT COUNT(*) FROM (
       SELECT tenant_id FROM child_execution_queue WHERE status IN (?, ?)
       UNION SELECT tenant_id FROM root_execution_queue WHERE status IN (?, ?))`,
    Queued,
    Running,
    Queued,
    Running,
  );
