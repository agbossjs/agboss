import { z } from "zod";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { ProbedTree } from "../tree-data-probe.js";
import { livingMarks } from "../fence-mark.js";
import { CLOSED_UNUSED } from "../tree-gone.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import {
  isMarkedBy,
  markFenceCollected,
  settleFenceCollected,
  unmarkFenceCollected,
} from "./sqlite-erasure-trees.js";

/**
 * The fence rows the GC of `sqlite-fence-gc.ts` works on (#1689), one page at a time: read, marked and asked about in one
 * transaction, settled in another. What makes a row collectable is here, read the same way in both.
 */

const Candidate = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  lease_ended_at: z.number(),
});

type CandidateRow = z.infer<typeof Candidate>;

/** What a fence row must be to go, `f` the row: read in the look and again in the removal. */
const COLLECTABLE = `f.lease_ended_at IS NOT NULL AND f.lease_ended_at < ?
  AND f.erased_at IS NULL AND f.hold_reason IS NULL
  AND NOT EXISTS (SELECT 1 FROM execution_leases l
    WHERE l.tenant_id = f.tenant_id AND l.root_execution_id = f.root_execution_id)
  AND NOT EXISTS (SELECT 1 FROM execution_ids i JOIN execution_leases c
    ON c.tenant_id = i.tenant_id AND c.root_execution_id = i.execution_id AND c.released <> 3
    WHERE i.tenant_id = f.tenant_id AND i.root_execution_id = f.root_execution_id)
  AND NOT EXISTS (SELECT 1 FROM agboss_erasure_blocks b WHERE b.tenant_id = f.tenant_id
    AND (b.kind = 'tenant' OR (b.kind = 'owner' AND b.owner_id = f.owner_id)
      OR (b.kind = 'thread' AND b.thread_id = f.thread_id)))`;

/** Another fence row of the same tenant, owner and thread (`f` the row): what still locates the thread for the owner. */
const siblingOf = (
  but = "",
): string => `EXISTS (SELECT 1 FROM agboss_tree_fences s WHERE s.tenant_id = f.tenant_id
  AND s.owner_id = f.owner_id AND s.thread_id = f.thread_id
  AND s.root_execution_id <> f.root_execution_id ${but})`;

export interface Position {
  readonly endedAt: number;
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

function candidatesOf(
  connection: SqliteConnection,
  cutoff: number,
  after: Position | undefined,
  size: number,
): readonly CandidateRow[] {
  const cursor =
    after === undefined
      ? { sql: "", args: [] }
      : {
          sql: "AND (f.lease_ended_at, f.tenant_id, f.root_execution_id) > (?, ?, ?)",
          args: [after.endedAt, after.tenantId, after.rootExecutionId],
        };
  return connection.database
    .prepare(
      `SELECT f.tenant_id, f.root_execution_id, f.owner_id, f.thread_id, f.lease_ended_at
       FROM agboss_tree_fences f WHERE ${COLLECTABLE} ${cursor.sql}
       ORDER BY f.lease_ended_at, f.tenant_id, f.root_execution_id LIMIT ?`,
    )
    .all(cutoff, ...cursor.args, size)
    .map((row) => Candidate.parse(row));
}

/** A row of the page as it was marked: the question for the stores, this sweep's mark, and whether the look relied on another row of the thread (the thread not asked). */
export interface MarkedRow {
  readonly row: CandidateRow;
  readonly mark: number;
  readonly tree: ProbedTree;
  readonly reliesOnSibling: boolean;
}

/**
 * The question about the row's tree, in the caller's transaction (the one that marks the tree). `earlier`: the roots of the
 * page before this row — they may go first, so none of them counts as the row that still locates the thread.
 */
function questionOf(
  connection: SqliteConnection,
  row: CandidateRow,
  earlier: readonly string[],
): Pick<MarkedRow, "tree" | "reliesOnSibling"> {
  const { database } = connection;
  const executionIds = database
    .prepare("SELECT execution_id FROM execution_ids WHERE tenant_id = ? AND root_execution_id = ?")
    .all(row.tenant_id, row.root_execution_id)
    .map((found) => String(found.execution_id));
  const isUnused =
    database
      .prepare(
        "SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ? AND ended_token = ?",
      )
      .get(row.root_execution_id, row.tenant_id, CLOSED_UNUSED) !== undefined;
  const base = {
    ...{ tenantId: row.tenant_id, rootExecutionId: row.root_execution_id, executionIds },
    ...(isUnused ? { isUnused } : {}),
  };
  // a row without an owner locates no thread for one (an owner's erasure reads the threads of its own rows only)
  const thread = row.owner_id === null ? null : row.thread_id;
  if (thread === null) return { tree: base, reliesOnSibling: false };
  const sibling =
    database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences f
         WHERE f.tenant_id = ? AND f.root_execution_id = ? AND ${siblingOf("AND s.root_execution_id NOT IN (SELECT value FROM json_each(?))")}`,
      )
      .get(row.tenant_id, row.root_execution_id, JSON.stringify(earlier)) !== undefined;
  return sibling
    ? { tree: base, reliesOnSibling: true }
    : { tree: { ...base, threadId: thread }, reliesOnSibling: false };
}

/** Whether the row is still what the look found (and, when the look relied on it, its sibling still there): in the caller's transaction. */
function isStill(
  connection: SqliteConnection,
  row: CandidateRow,
  look: { readonly cutoff: number; readonly reliesOnSibling: boolean },
): boolean {
  return (
    connection.database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences f WHERE f.tenant_id = ? AND f.root_execution_id = ?
         AND f.lease_ended_at = ? AND ${COLLECTABLE} ${look.reliesOnSibling ? `AND ${siblingOf()}` : ""}`,
      )
      .get(row.tenant_id, row.root_execution_id, row.lease_ended_at, look.cutoff) !== undefined
  );
}

export const treeOf = (row: CandidateRow): ExecutionTree => ({
  tenantId: row.tenant_id,
  rootExecutionId: row.root_execution_id,
});

export const positionOf = (row: CandidateRow): Position => ({
  endedAt: row.lease_ended_at,
  tenantId: row.tenant_id,
  rootExecutionId: row.root_execution_id,
});

/**
 * The marks that sweeps left which died before they settled (`fence-mark.ts`), lifted: also on a row an open erasure blocks, or a
 * hold keeps, which no page reads. Only while the fence row is there — a collected tree stays collected. Read by an index of the
 * marks alone (`execution_ids_fence_marks`).
 */
export function liftedStaleMarks(connection: SqliteConnection, now: number): void {
  const living = livingMarks(now);
  connection.database
    .prepare(
      `UPDATE execution_ids SET fence_collected = -fence_collected
       WHERE fence_collected > 0 AND fence_collected NOT BETWEEN ? AND ?
       AND EXISTS (SELECT 1 FROM agboss_tree_fences f
         WHERE f.tenant_id = execution_ids.tenant_id AND f.root_execution_id = execution_ids.execution_id)`,
    )
    .run(living.from, living.to);
}

/**
 * The next page of candidates, each marked as being collected (#1689 re-review), in one transaction: from here on a payload
 * write of the trees is refused, so what the stores answer next is all they will ever hold. The question is read in the same
 * transaction: an execution id claimed, or a sibling row gone, between the two would be missing from it. The marks are this
 * sweep's own, each greater than the one before it: two sweeps never share one.
 */
export function markedPage(
  connection: SqliteConnection,
  look: { readonly cutoff: number; readonly now: number },
  after: Position | undefined,
  size: number,
): readonly MarkedRow[] {
  return connection.transaction(() => {
    const page = candidatesOf(connection, look.cutoff, after, size);
    return page.map((row, at) => {
      const mark = markFenceCollected(connection.database, treeOf(row), look.now);
      const earlier = page.slice(0, at).map((one) => one.root_execution_id);
      return { row, mark, ...questionOf(connection, row, earlier) };
    });
  });
}

/**
 * One row settled, in the caller's transaction: removed while the stores hold nothing, the mark is still this sweep's and the
 * row is still what the look found — else this sweep's mark lifted (never another's) and the row kept. Whether it went.
 */
function isSettledGone(
  connection: SqliteConnection,
  { row, mark, reliesOnSibling }: MarkedRow,
  look: { readonly cutoff: number; readonly isHeld: boolean },
): boolean {
  const tree = treeOf(row);
  const isGoing =
    !look.isHeld &&
    isMarkedBy(connection.database, tree, mark) &&
    isStill(connection, row, { cutoff: look.cutoff, reliesOnSibling });
  if (!isGoing) {
    unmarkFenceCollected(connection.database, tree, mark);
    return false;
  }
  connection.database
    .prepare("DELETE FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?")
    .run(row.tenant_id, row.root_execution_id);
  settleFenceCollected(connection.database, tree);
  return true;
}

/** The page settled in one transaction, each row by its answer; a row without one was not asked about: its mark is lifted. The trees that went. */
export function settledPage(
  connection: SqliteConnection,
  page: readonly MarkedRow[],
  look: { readonly cutoff: number; readonly answers: readonly boolean[] },
): readonly ExecutionTree[] {
  return connection.transaction(() =>
    page.flatMap((marked, at) => {
      const isHeld = look.answers[at] !== false;
      return isSettledGone(connection, marked, { cutoff: look.cutoff, isHeld })
        ? [treeOf(marked.row)]
        : [];
    }),
  );
}
