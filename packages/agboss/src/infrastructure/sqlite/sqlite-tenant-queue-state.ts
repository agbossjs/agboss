import type { DatabaseSync } from "node:sqlite";
import { EXECUTION_LEASE } from "../../app/lease-fence.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import {
  REBASE_FROM,
  advancedTime,
  chargeOf,
  chargedState,
  keepsVirtualTime,
  virtualStartOf,
  type QueueClaimFairness,
  type QueueLevel,
} from "../tenant-fairness.js";
import { waitingSharesOf } from "./sqlite-waiting-tenants.js";

/**
 * What the two SQLite queues read and write of a tenant for the fair claim (#1616): its rows at work, counted live from both queues'
 * tables — never a counter, so a claimer that died leaves no place leaked — and its virtual time at each level, charged in the
 * claim's own `BEGIN IMMEDIATE` transaction and given back in the requeue's.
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

/**
 * The paused rows an answer resumed, found by the live leases (`?` now): the many that rest are never read. A parked root (#1890, no
 * end) is none of them: it did not begin, whoever holds its tree's lease.
 */
const resumedSql = (table: string, rootColumn: string): string =>
  `SELECT q.tenant_id FROM execution_leases l INDEXED BY execution_leases_live
     CROSS JOIN ${table} q ON q.tenant_id = l.tenant_id AND q.execution_id = l.root_execution_id
   WHERE l.released = 0 AND l.expires_at > ? AND q.status = 'paused' AND q.ended_at IS NOT NULL AND ${movedSql(rootColumn)}`;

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

/** The virtual time `V` of the level of `queue` whose depth is the SQL `depth`; 0 before the level's first charged claim. */
export const systemTimeSql = (queue: QueueLevel["queue"], depth: string): string =>
  `COALESCE((SELECT v.virtual_time FROM queue_system_time v WHERE v.queue = '${queue}' AND v.depth = ${depth}), 0)`;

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
const numberOf = (
  database: DatabaseSync,
  sql: string,
  ...params: readonly (string | number)[]
): number => Number(Object.values(database.prepare(sql).get(...params) ?? {})[0] ?? 0);

/** The level's `V` for a claim to charge by; once it is `REBASE_FROM`, 0, and taken off the level's tenants (`rebasedTime`). */
function systemTimeOf(database: DatabaseSync, { queue, depth }: QueueLevel): number {
  const systemTime = numberOf(database, `SELECT ${systemTimeSql(queue, "?")}`, depth);
  if (systemTime < REBASE_FROM) return systemTime;
  database
    .prepare(
      "UPDATE tenant_queue_state SET virtual_time = MAX(virtual_time - ?, 0) WHERE queue = ? AND depth = ?",
    )
    .run(systemTime, queue, depth);
  return 0;
}

/**
 * The claim of a row at `level` charged to its tenant (`chargedState`): its next one there starts the charge later, and the level's
 * virtual time moves on (`advancedTime`) by the shares of the tenants that wait at it, the claimed row still queued — only for a strategy
 * that keeps a virtual time. What it was charged, to keep on the claimed row; `undefined` for nothing. Call it in the claim's transaction,
 * for the row it takes and for none it skips.
 */
export function chargedTenant(
  database: DatabaseSync,
  claimed: { readonly tenantId: string; readonly tenantWeight?: number | undefined },
  level: QueueLevel,
  claim: { readonly fairness: QueueClaimFairness | undefined; readonly at: number },
): number | undefined {
  const { fairness, at } = claim;
  if (fairness === undefined || !keepsVirtualTime(fairness)) return undefined;
  const { tenantId } = claimed;
  const { queue, depth } = level;
  const charge = chargeOf(fairness.strategy, claimed.tenantWeight);
  // before the tenant's own time is read: it may take `V` off that too
  const systemTime = systemTimeOf(database, level);
  const virtualTime = numberOf(
    database,
    "SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = ? AND queue = ? AND depth = ?",
    ...[tenantId, queue, depth],
  );
  const stored = { virtualTime, claimedTotal: 0, updatedAt: new Date(at) };
  const next = chargedState(stored, systemTime, charge, stored.updatedAt);
  const waiting = waitingSharesOf(database, level, fairness);
  database
    .prepare(
      "INSERT OR REPLACE INTO queue_system_time (queue, depth, virtual_time, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run(queue, depth, advancedTime(systemTime, virtualStartOf(stored, systemTime), waiting), at);
  database
    .prepare(
      `INSERT INTO tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (tenant_id, queue, depth) DO UPDATE SET virtual_time = excluded.virtual_time,
         claimed_total = claimed_total + 1, updated_at = excluded.updated_at`,
    )
    .run(tenantId, queue, depth, next.virtualTime, at);
  return charge;
}

/** The claim of `level`'s row is put back: its tenant gets back what the row says it was charged. Call it before the row is queued, in its transaction. */
export function givenBack(
  database: DatabaseSync,
  { queue, depth }: QueueLevel,
  claim: { readonly tenantId: string; readonly executionId: string; readonly claimedAt: number },
): void {
  const { tenantId, executionId, claimedAt } = claim;
  database
    .prepare(
      `UPDATE tenant_queue_state SET virtual_time = virtual_time - COALESCE((SELECT fair_charge FROM ${queue}_execution_queue
         WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?), 0)
       WHERE tenant_id = ? AND queue = ? AND depth = ?`,
    )
    .run(tenantId, executionId, Running, claimedAt, tenantId, queue, depth);
}

/** That the level of `s` has nothing queued. */
const EMPTY_LEVEL = `CASE s.queue
  WHEN 'root' THEN NOT EXISTS (SELECT 1 FROM root_execution_queue r INDEXED BY root_execution_queue_tenants WHERE r.status = 'queued' AND r.erased = 0)
  ELSE NOT EXISTS (SELECT 1 FROM child_execution_queue c INDEXED BY child_execution_queue_tenants WHERE c.status = 'queued' AND c.depth = s.depth) END`;

/**
 * What the levels keep and no claim needs, removed (`prunedLevels`): a whole level nobody claimed from since `cutoff` and nothing waits
 * at, and of the others the tenants untouched since `cutoff` and not ahead of the level's virtual time.
 */
export function prunedStates(database: DatabaseSync, cutoff: number): void {
  const levels = database
    .prepare(
      `DELETE FROM queue_system_time AS s WHERE s.updated_at < ? AND ${EMPTY_LEVEL} RETURNING queue, depth`,
    )
    .all(cutoff);
  for (const { queue, depth } of levels)
    for (const table of ["tenant_queue_state", "queue_waiting_shares"])
      database
        .prepare(`DELETE FROM ${table} WHERE queue = ? AND depth = ?`)
        .run(queue ?? null, depth ?? null);
  database
    .prepare(
      `DELETE FROM tenant_queue_state AS s WHERE s.updated_at < ? AND s.virtual_time <= COALESCE(
         (SELECT v.virtual_time FROM queue_system_time v WHERE v.queue = s.queue AND v.depth = s.depth), 0)`,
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
