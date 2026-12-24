import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { CLUSTER_LEASE_EXPIRY } from "../cluster-lease-types.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { ChildDemandCounts, DemandQuery, UnleasedRootCounts } from "../wake-demand.js";
import { START_WAIT, RESEND_WAIT } from "../wake-demand-waits.js";
import { WakeRefusalKind } from "../wake-refusals.js";
import { notRefused } from "./sqlite-wake-refusals.js";

/**
 * The wake demand (#786) on a SQLite file: each count one statement over the committed rows, so an instance that holds
 * nothing reads the same as one that works. The clauses name the rows by alias: `r` a root's record (`terns`), `f` its fence,
 * `l` a lease. A tree with no fence row is neither frozen nor marked; one with no lease row is held by nobody.
 */

const FROZEN = "(COALESCE(f.is_externally_paused, 0) = 1 OR f.hold_reason IS NOT NULL)";
/** A cancel or a stop ends a tree whatever freezes it. */
const ENDING = "(f.cancel_requested_at IS NOT NULL OR f.stop_mode IS NOT NULL)";
const MOVABLE = `(f.erased_at IS NULL AND (NOT ${FROZEN} OR ${ENDING}))`;
/** A root whose record says `running` under an operator's pause: a worker writes that it rests. A held one is the hold policy's. */
const ROOT_MOVABLE = `(f.erased_at IS NULL AND (f.hold_reason IS NULL OR ${ENDING}))`;
/** Released 3 is retired: nobody gets that lease again. */
const FREE =
  "(l.root_execution_id IS NULL OR l.released IN (1, 2) OR (l.released = 0 AND l.expires_at <= ?))";
/** The row only mirrors a cluster's lease: the cluster says whether it is live. */
const MIRRORED = `(l.released = 0 AND l.expires_at = ${String(CLUSTER_LEASE_EXPIRY.getTime())})`;
const FENCE_OF_RECORD =
  "LEFT JOIN agboss_tree_fences f ON f.tenant_id = r.tenant_id AND f.root_execution_id = r.run_id";
const RECORD_OF = (alias: string): string =>
  `r.tenant_id = ${alias}.tenant_id AND r.run_id = ${alias}.root_execution_id`;

interface Clause {
  readonly sql: string;
  readonly values: readonly SQLInputValue[];
}

/** `AND …` for the trees `query` asks for, over the record `r`; `isRecordKept`: also a tree with no record. */
function askedOf(query: DemandQuery, tree = "r.tenant_id, r.run_id", isRecordKept = false): Clause {
  const { buildId, workflows } = query;
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];
  if (workflows !== undefined) {
    const listed = `r.bundle IN (${workflows.map(() => "?").join(", ")})`;
    clauses.push(isRecordKept ? `(r.run_id IS NULL OR ${listed})` : listed);
    values.push(...workflows);
  }
  if (buildId !== undefined) {
    clauses.push(`(${tree}) IN (SELECT b.tenant_id, b.root_execution_id FROM agboss_execution_builds b
      WHERE b.latest_build_id = ?)`);
    values.push(buildId);
  }
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(""), values };
}

const Counted = z.object({ n: z.number() });
const countOf = (database: DatabaseSync, sql: string, values: readonly SQLInputValue[]): number =>
  Counted.parse(database.prepare(sql).get(...values)).n;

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
      kind: `CASE WHEN ${ENDING} THEN 'ending' ELSE 'root' END`,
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

const CHILDREN = `FROM child_execution_queue c
  LEFT JOIN agboss_tree_fences f ON f.tenant_id = c.tenant_id AND f.root_execution_id = c.root_execution_id`;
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
  const running = `${RUNNING_CHILDREN}${build} AND EXISTS (SELECT 1 FROM terns r
    WHERE ${RECORD_OF("c")} AND r.status = 'running'${ofRoot.sql})`;
  const values = [...builds, ...ofRoot.values];
  return {
    queued: countOf(
      database,
      `SELECT COUNT(*) AS n ${CHILDREN} WHERE c.status = 'queued' AND ${MOVABLE}${build}`,
      builds,
    ),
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

/** `AND …` for the queued roots the asked pool takes: those pinned to a canary's build, or a primary's own and the unpinned. */
function lineOf({ buildId, primaryBuildId }: DemandQuery): Clause {
  if (buildId !== undefined) return { sql: " AND q.target_build_id = ?", values: [buildId] };
  if (primaryBuildId === undefined) return { sql: "", values: [] };
  const sql = " AND (q.target_build_id IS NULL OR q.target_build_id = ?)";
  return { sql, values: [primaryBuildId] };
}

/** `RootExecutionQueueRepository.countDemand` at `now` (ms): what waits, and what a claimer died with before it began; never a shadow (#1665). */
export function rootDemandOf(database: DatabaseSync, now: number, query: DemandQuery = {}): number {
  const line = lineOf(query);
  const row = { tenant: "q.tenant_id", row: "q.execution_id" };
  const left = notRefused(WakeRefusalKind.QueuedRoot, row, query, now);
  return countOf(
    database,
    `SELECT COUNT(*) AS n FROM root_execution_queue q
     WHERE q.erased = 0 AND COALESCE(q.is_shadow_dry_run, 0) = 0${line.sql} AND (q.status = 'queued'
       OR (q.status = 'running' AND q.claimed_at <= ? AND NOT EXISTS (SELECT 1 FROM terns r
         WHERE r.tenant_id = q.tenant_id AND r.run_id = q.execution_id AND r.status <> 'queued')))${left.sql}`,
    [...line.values, now - START_WAIT, ...left.values],
  );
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
  const poll = left(WakeRefusalKind.Poll);
  const resend = left(WakeRefusalKind.Resend);
  return {
    sql: `p.status = 'pending' AND (
  (p.expires_at <= ? AND r.status = 'paused' AND NOT ${FROZEN}${expiry.sql})
  OR (p.remind_at <= ? AND f.hold_reason IS NULL)
  OR (p.next_poll_at <= ? AND (p.poll_claimed_until IS NULL OR p.poll_claimed_until <= ?)
    AND (p.expires_at IS NULL OR p.expires_at > ?) AND NOT ${FROZEN} AND NOT ${ENDING}${poll.sql})
  OR (p.is_sent = 0 AND ${pauseField("reassignedFrom")} IS NOT NULL AND ${pauseField("askedAt")} < ?${resend.sql}))`,
    values: [
      ...[at, ...expiry.values],
      ...[at, at, at, at, ...poll.values],
      ...[resendBefore, ...resend.values],
    ],
  };
}

function duePausesOf(database: DatabaseSync, now: Date, query: DemandQuery): number {
  const due = pendingDueOf(now, query);
  const asked = askedOf(query);
  return countOf(
    database,
    `SELECT COUNT(*) AS n FROM pauses p JOIN terns r ON ${RECORD_OF("p")} ${FENCE_OF_RECORD}
  WHERE p.status IN ('pending', 'resolved') AND f.erased_at IS NULL AND (
    r.status NOT IN ('queued', 'running', 'paused')
    OR (p.status = 'resolved' AND r.status = 'paused' AND NOT ${FROZEN})
    OR (${due.sql}))${asked.sql}`,
    [...due.values, ...asked.values],
  );
}

/** A notice outlives its root's record: with none it is nobody else's. */
const DUE_NOTICES = `SELECT COUNT(*) AS n FROM pause_notices n
  LEFT JOIN pauses p ON p.tenant_id = n.tenant_id AND p.pause_id = n.pause_id
  LEFT JOIN terns r ON ${RECORD_OF("p")}
  LEFT JOIN agboss_tree_fences f ON f.tenant_id = p.tenant_id AND f.root_execution_id = p.root_execution_id
  WHERE n.is_dead = 0 AND n.next_attempt_at <= ? AND n.head_written_at IS NOT NULL
    AND (n.claimed_until IS NULL OR n.claimed_until <= ?) AND f.erased_at IS NULL`;

/** `PausedExecutionRepository.countDueActions`. */
export function dueActionsOf(database: DatabaseSync, now: Date, query: DemandQuery = {}): number {
  const at = now.toISOString();
  const asked = askedOf(query, "p.tenant_id, p.root_execution_id", true);
  const row = { tenant: "n.tenant_id", row: "n.pause_id || ':' || n.recipient" };
  const left = notRefused(WakeRefusalKind.Notice, row, query, now.getTime());
  const values = [at, at, ...asked.values, ...left.values];
  const notices = countOf(database, `${DUE_NOTICES}${asked.sql}${left.sql}`, values);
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
