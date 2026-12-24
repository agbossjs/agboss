import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { DemandQuery } from "../wake-demand.js";
import { START_WAIT } from "../wake-demand-waits.js";
import {
  WakeRefusalKind,
  type WaitingKind,
  type WaitingPage,
  type WaitingRow,
} from "../wake-refusals.js";
import { MOVABLE, RECORD_OF, askedOf, countOf } from "./sqlite-wake-clauses.js";
import { notRefused, VERSION_SQL } from "./sqlite-wake-refusals.js";

/**
 * The rows that wait for a claimer (#786): the queued roots, the queued children and the notices to deliver. One statement
 * says which they are; the wake demand counts them, and a worker that claimed all it may lists what is left, to refuse it.
 */

interface Waiting {
  /** `FROM … WHERE …`, whole. */
  readonly sql: string;
  readonly values: readonly SQLInputValue[];
  /** The columns of a listed row, in SQL. */
  readonly tenant: string;
  readonly row: string;
  readonly root: string;
}

/** The queued roots the asked pool takes: those pinned to a canary's build, or a primary's own and the unpinned. */
function lineOf({ buildId, primaryBuildId }: DemandQuery): Pick<Waiting, "sql" | "values"> {
  if (buildId !== undefined) return { sql: " AND q.target_build_id = ?", values: [buildId] };
  if (primaryBuildId === undefined) return { sql: "", values: [] };
  const sql = " AND (q.target_build_id IS NULL OR q.target_build_id = ?)";
  return { sql, values: [primaryBuildId] };
}

/** What waits, and what a claimer died with before it began; never a shadow (#1665). */
function queuedRoots(query: DemandQuery, now: number): Waiting {
  const line = lineOf(query);
  const at = { tenant: "q.tenant_id", row: "q.execution_id" };
  const left = notRefused(WakeRefusalKind.QueuedRoot, at, query, now);
  return {
    ...at,
    root: "q.execution_id",
    sql: `FROM root_execution_queue q
     WHERE q.erased = 0 AND COALESCE(q.is_shadow_dry_run, 0) = 0${line.sql} AND (q.status = 'queued'
       OR (q.status = 'running' AND q.claimed_at <= ? AND NOT EXISTS (SELECT 1 FROM terns r
         WHERE r.tenant_id = q.tenant_id AND r.run_id = q.execution_id AND r.status <> 'queued')))${left.sql}`,
    values: [...line.values, now - START_WAIT, ...left.values],
  };
}

export const CHILDREN = `FROM child_execution_queue c
  LEFT JOIN agboss_tree_fences f ON f.tenant_id = c.tenant_id AND f.root_execution_id = c.root_execution_id`;

function queuedChildren(query: DemandQuery, now: number): Waiting {
  const { buildId } = query;
  const at = { tenant: "c.tenant_id", row: "c.execution_id" };
  const left = notRefused(WakeRefusalKind.QueuedChild, at, query, now);
  const build = buildId === undefined ? "" : " AND c.build_id = ?";
  return {
    ...at,
    root: "c.root_execution_id",
    sql: `${CHILDREN} WHERE c.status = 'queued' AND ${MOVABLE}${build}${left.sql}`,
    values: [...(buildId === undefined ? [] : [buildId]), ...left.values],
  };
}

/** A notice outlives its root's record: with none it is nobody else's. */
function dueNotices(query: DemandQuery, now: number): Waiting {
  const instant = new Date(now).toISOString();
  const asked = askedOf(query, "p.tenant_id, p.root_execution_id", true);
  const at = { tenant: "n.tenant_id", row: "n.pause_id || ':' || n.recipient" };
  const left = notRefused(WakeRefusalKind.Notice, at, query, now);
  return {
    ...at,
    root: "COALESCE(p.root_execution_id, '')",
    sql: `FROM pause_notices n
  LEFT JOIN pauses p ON p.tenant_id = n.tenant_id AND p.pause_id = n.pause_id
  LEFT JOIN terns r ON ${RECORD_OF("p")}
  LEFT JOIN agboss_tree_fences f ON f.tenant_id = p.tenant_id AND f.root_execution_id = p.root_execution_id
  WHERE n.is_dead = 0 AND n.next_attempt_at <= ? AND n.head_written_at IS NOT NULL
    AND (n.claimed_until IS NULL OR n.claimed_until <= ?) AND f.erased_at IS NULL${asked.sql}${left.sql}`,
    values: [instant, instant, ...asked.values, ...left.values],
  };
}

const WAITING: Readonly<Record<WaitingKind, (query: DemandQuery, now: number) => Waiting>> = {
  [WakeRefusalKind.QueuedRoot]: queuedRoots,
  [WakeRefusalKind.QueuedChild]: queuedChildren,
  [WakeRefusalKind.Notice]: dueNotices,
};

/** How many rows of `kind` wait at `now` (ms). */
export function waitingOf(
  database: DatabaseSync,
  kind: WaitingKind,
  now: number,
  query: DemandQuery = {},
): number {
  const { sql, values } = WAITING[kind](query, now);
  return countOf(database, `SELECT COUNT(*) AS n ${sql}`, values);
}

/** `RootExecutionQueueRepository.countDemand` at `now`. */
export const waitingRootsOf = (database: DatabaseSync, now: Date, query?: DemandQuery): number =>
  waitingOf(database, WakeRefusalKind.QueuedRoot, now.getTime(), query);

const Row = z.object({
  tenant: z.string(),
  row: z.string(),
  root: z.string(),
  version: z.string(),
});

/** `ExecutionLeaseRepository.findWaitingRows`: the rows `waitingOf` counts, a page in the order of their keys. */
export function waitingPageOf(
  database: DatabaseSync,
  kind: WaitingKind,
  now: number,
  page: {
    readonly query: DemandQuery;
    readonly limit: number;
    readonly after?: string | undefined;
  },
): WaitingPage {
  const { sql, values, tenant, row, root } = WAITING[kind](page.query, now);
  const key = `(${tenant} || char(0) || ${row})`;
  const rows = database
    .prepare(
      `SELECT ${tenant} AS tenant, ${row} AS row, ${root} AS root, ${VERSION_SQL[kind]} AS version ${sql}
       AND ${key} > ? ORDER BY ${key} LIMIT ?`,
    )
    .all(...values, page.after ?? "", page.limit + 1)
    .map((one): WaitingRow => {
      const found = Row.parse(one);
      const { tenant: tenantId, row: rowId, root: rootExecutionId, version } = found;
      return { kind, tenantId, rowId, rootExecutionId, version };
    });
  const items = rows.slice(0, page.limit);
  const last = items.at(-1);
  return rows.length > page.limit && last !== undefined
    ? { items, next: `${last.tenantId}\u0000${last.rowId}` }
    : { items };
}
