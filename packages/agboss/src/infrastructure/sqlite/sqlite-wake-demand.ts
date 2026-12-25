import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { ChildDemandCounts, DemandQuery, UnleasedRootCounts } from "../wake-demand.js";
export { childDemandByRootOf, childDemandRootsOf } from "./sqlite-split-demand.js";
import { stepOf } from "../in-memory-step.js";
import { RESEND_WAIT } from "../wake-demand-waits.js";
import { WakeRefusalKind } from "../wake-refusals.js";
import {
  askedOf,
  countOf,
  ENDING,
  FENCE_OF_RECORD,
  FREE,
  FROZEN,
  MIRRORED,
  MOVABLE,
  RECORD_OF,
  ROOT_MOVABLE,
  type Clause,
} from "./sqlite-wake-clauses.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { CHILDREN, waitingOf } from "./sqlite-wake-queues.js";
import { notRefused } from "./sqlite-wake-refusals.js";

/**
 * The wake demand (#786) on a SQLite file: each count one statement over the committed rows, so an instance that holds
 * nothing reads the same as one that works. The clauses name the rows by alias: `r` a root's record, `f` its fence,
 * `l` a lease. A tree with no fence row is neither frozen nor marked; one with no lease row is held by nobody.
 */

const TreeRow = z.object({ tenant_id: z.string(), id: z.string() });
const treesOf = (
  database: DatabaseSync,
  sql: string,
  values: readonly SQLInputValue[],
): readonly ExecutionTree[] =>
  database
    .prepare(sql)
    .all(...values)
    .map((row) => {
      const { tenant_id: tenantId, id } = TreeRow.parse(row);
      return { tenantId, rootExecutionId: id };
    });

/** The running roots, found by their status without the ended ones, with their fence and lease. */
const RUNNING_ROOTS = `FROM terns r ${FENCE_OF_RECORD}
  LEFT JOIN execution_leases l ON l.tenant_id = r.tenant_id AND l.root_execution_id = r.run_id
  WHERE r.status = 'running' AND r.run_id IS NOT NULL AND ${ROOT_MOVABLE}`;

const HAS_OPEN_PAUSE = `EXISTS (SELECT 1 FROM pauses p WHERE p.tenant_id = r.tenant_id
  AND p.root_execution_id = r.run_id AND p.status IN ('pending', 'resolved'))`;
/** The thread's last status change is an operator's pause or hold, or the lift of one. */
const IS_UNPARKING = `EXISTS (SELECT 1 FROM thread_status_transitions h WHERE h.tenant_id = r.tenant_id
  AND h.thread_id = r.thread_id AND h.seq = (SELECT MAX(m.seq) FROM thread_status_transitions m
    WHERE m.tenant_id = r.tenant_id AND m.thread_id = r.thread_id)
  AND (h.to_status IN ('externally-paused', 'held') OR h.trigger IN ('unpause', 'lift-hold')))`;
/** What the sweep's looks end (a cancel or a stop that died, whatever freezes the tree) and what they wake, on the records' status index. */
const UNFINISHED_MOVES = `SELECT COUNT(*) AS n FROM terns r ${FENCE_OF_RECORD}
  LEFT JOIN execution_leases l ON l.tenant_id = r.tenant_id AND l.root_execution_id = r.run_id
  WHERE r.status = 'paused' AND r.run_id IS NOT NULL AND f.erased_at IS NULL AND COALESCE(l.released, 0) <> 3
    AND (${ENDING} OR (NOT ${HAS_OPEN_PAUSE} AND NOT ${FROZEN} AND ${IS_UNPARKING}))`;

/** `AND …`: no worker has refused the root of the record `r` (#786), as work to continue or as an end to make. */
const rootNotRefused = (query: DemandQuery, now: number): Clause =>
  notRefused(
    WakeRefusalKind.Root,
    {
      tenant: "r.tenant_id",
      row: "r.run_id",
      kind: `CASE WHEN ${ENDING} OR r.status NOT IN ('running', 'paused') THEN 'ending' ELSE 'root' END`,
    },
    query,
    now,
  );

/** `ExecutionRecordRepository.countUnleasedRunningRoots` at `now` (ms). */
export function unleasedRootsOf(
  database: DatabaseSync,
  now: number,
  query: DemandQuery = {},
): UnleasedRootCounts {
  const wanted = askedOf(query);
  const left = rootNotRefused(query, now);
  const asked = { sql: wanted.sql + left.sql, values: [...wanted.values, ...left.values] };
  return {
    unleasedRunningRoots: countOf(
      database,
      `SELECT COUNT(*) AS n ${RUNNING_ROOTS} AND ${FREE}${asked.sql}`,
      [now, ...asked.values],
    ),
    unfinishedMoves: countOf(database, `${UNFINISHED_MOVES}${asked.sql}`, asked.values),
    clusterLeased: treesOf(
      database,
      `SELECT r.tenant_id, r.run_id AS id ${RUNNING_ROOTS} AND ${MIRRORED}${asked.sql}`,
      asked.values,
    ),
  };
}

/** A child's own lease row is keyed by its execution id; its parent takes it back only while the root runs. */
const RUNNING_CHILDREN = `${CHILDREN}
  LEFT JOIN execution_leases l ON l.tenant_id = c.tenant_id AND l.root_execution_id = c.execution_id
  WHERE c.status = 'running' AND ${MOVABLE}`;

/** `ChildExecutionQueueRepository.countDemand` at `now` (ms). */
export function childDemandOf(
  database: DatabaseSync,
  now: number,
  query: DemandQuery = {},
): ChildDemandCounts {
  const { buildId, workflows } = query;
  const build = buildId === undefined ? "" : " AND c.build_id = ?";
  const builds = buildId === undefined ? [] : [buildId];
  const ofRoot = askedOf({ workflows });
  // a root nobody continues waits for no child: `l` is the root's lease inside, the child's outside
  const left = rootNotRefused(query, now);
  const running = `${RUNNING_CHILDREN}${build} AND EXISTS (SELECT 1 FROM terns r
    LEFT JOIN execution_leases l ON l.tenant_id = r.tenant_id AND l.root_execution_id = r.run_id
    WHERE ${RECORD_OF("c")} AND r.status = 'running'${ofRoot.sql}${left.sql})`;
  const values = [...builds, ...ofRoot.values, ...left.values];
  return {
    queued: waitingOf(database, WakeRefusalKind.QueuedChild, now, query),
    unleasedRunning: countOf(database, `SELECT COUNT(*) AS n ${running} AND ${FREE}`, [
      ...values,
      now,
    ]),
    clusterLeased: treesOf(
      database,
      `SELECT c.tenant_id, c.execution_id AS id ${running} AND ${MIRRORED}`,
      values,
    ),
  };
}

const pauseField = (name: string): string =>
  `CASE WHEN json_valid(p.pause) THEN json_extract(p.pause, '$.${name}') END`;
/** A pending pause a timer has something to do with at `at`, and that no worker has refused; the clauses in the order of their values. */
function pendingDueOf(now: Date, query: DemandQuery): Clause {
  const at = now.toISOString();
  const resendBefore = new Date(now.getTime() - RESEND_WAIT).toISOString();
  const row = { tenant: "p.tenant_id", row: "p.pause_id" };
  const left = (kind: WakeRefusalKind): Clause => notRefused(kind, row, query, now.getTime());
  const expiry = left(WakeRefusalKind.Expiry);
  const reminder = left(WakeRefusalKind.Reminder);
  const poll = left(WakeRefusalKind.Poll);
  const resend = left(WakeRefusalKind.Resend);
  return {
    sql: `p.status = 'pending' AND (
  (p.expires_at <= ? AND r.status = 'paused' AND NOT ${FROZEN}${expiry.sql})
  OR (p.remind_at <= ? AND f.hold_reason IS NULL${reminder.sql})
  OR (p.next_poll_at <= ? AND (p.poll_claimed_until IS NULL OR p.poll_claimed_until <= ?)
    AND (p.expires_at IS NULL OR p.expires_at > ?) AND NOT ${FROZEN} AND NOT ${ENDING}${poll.sql})
  OR (p.is_sent = 0 AND ${pauseField("reassignedFrom")} IS NOT NULL AND ${pauseField("askedAt")} < ?${resend.sql}))`,
    values: [
      ...[at, ...expiry.values],
      ...[at, ...reminder.values],
      ...[at, at, at, ...poll.values],
      ...[resendBefore, ...resend.values],
    ],
  };
}

function duePausesOf(database: DatabaseSync, now: Date, query: DemandQuery): number {
  const due = pendingDueOf(now, query);
  const left = rootNotRefused(query, now.getTime());
  const asked = askedOf(query);
  return countOf(
    database,
    `SELECT COUNT(*) AS n FROM pauses p JOIN terns r ON ${RECORD_OF("p")} ${FENCE_OF_RECORD}
  LEFT JOIN execution_leases l ON l.tenant_id = r.tenant_id AND l.root_execution_id = r.run_id
  WHERE p.status IN ('pending', 'resolved') AND f.erased_at IS NULL AND (
    (r.status NOT IN ('queued', 'running', 'paused')${left.sql})
    OR (p.status = 'resolved' AND r.status = 'paused' AND NOT ${FROZEN}${left.sql})
    OR (r.status IN ('queued', 'running', 'paused') AND ${due.sql}))${asked.sql}`,
    [...left.values, ...left.values, ...due.values, ...asked.values],
  );
}

/** `PausedExecutionRepository.countDueActions`. */
export function dueActionsOf(database: DatabaseSync, now: Date, query: DemandQuery = {}): number {
  const notices = waitingOf(database, WakeRefusalKind.Notice, now.getTime(), query);
  return duePausesOf(database, now, query) + notices;
}

/** `ExecutionLeaseRepository.countDueHoldActions` at `now` (ms), on the held trees' index. */
export function dueHoldActionsOf(
  database: DatabaseSync,
  now: number,
  query: DemandQuery = {},
): number {
  const asked = askedOf(query);
  return countOf(
    database,
    `SELECT COUNT(*) AS n FROM agboss_tree_fences f JOIN terns r ON ${RECORD_OF("f")}
       WHERE f.hold_reason IS NOT NULL AND f.lift_at IS NULL AND f.erased_at IS NULL
         AND f.hold_action_at <= ?${asked.sql}`,
    [now, ...asked.values],
  );
}

/** `ExecutionLeaseRepository.countUnfinishedErasures` at `now` (ms): under no runner's live lease. */
export function unfinishedErasuresOf(database: DatabaseSync, now: number): number {
  const left = notRefused(
    WakeRefusalKind.Erasure,
    { tenant: "j.tenant_id", row: "j.job_id" },
    {},
    now,
  );
  return countOf(
    database,
    `SELECT COUNT(*) AS n FROM agboss_erasure_jobs j
       WHERE j.status NOT IN ('completed', 'cancelled') AND j.lease_until <= ?${left.sql}`,
    [now, ...left.values],
  );
}

/** `unleasedRootsOf` as one synchronous step, by this process's clock: its lease rows are written by it. */
export const unleasedRootsRead = (
  connection: Pick<SqliteConnection, "database">,
  clock: Pick<Clock, "now">,
  query?: DemandQuery,
): Promise<UnleasedRootCounts> =>
  stepOf(() => unleasedRootsOf(connection.database, clock.now().getTime(), query));
