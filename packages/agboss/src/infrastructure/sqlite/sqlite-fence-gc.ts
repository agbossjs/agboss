import { z } from "zod";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { HoldsData, ProbedTree } from "../tree-data-probe.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { markedFenceCollected } from "./sqlite-erasure-trees.js";

/**
 * The GC of the trees' fence rows on a SQLite file (#1689, decision C). A fence row (`agboss_tree_fences`) is the locator an
 * erasure by owner or thread finds a tree's rows by, and — for an owner — the threads its trees ran in. It goes only when
 * removing it changes nothing an erasure finds:
 *
 * - its lease ended before the cutoff (`lease_ended_at`, stamped by the sweep that removed the lease row) and no lease row is
 *   back — so no holder or takeover is live, and a late write of the tree meets no lease and is refused;
 * - it is neither erased nor held (P9: those stay for good), and no unfinished erasure blocks its keys;
 * - no store holds data of the tree (its root, any of its executions), and — when it carries an owner and a thread — either
 *   another row of the same tenant, owner and thread is left after it goes, or no store holds data of the thread.
 *
 * The execution ids are never removed. The stores are asked outside the transaction; the removal checks again inside it that
 * the row is still what was looked at (the same `lease_ended_at`, no lease row, not erased, not held, not blocked) and, when
 * the look relied on another row of the thread, that the other row is still there.
 */

/** A page of candidates, the most one ask reads: read in one group, asked about (the stores await), removed one by one. */
const CANDIDATES_PER_READ = 100;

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
  AND NOT EXISTS (SELECT 1 FROM agboss_erasure_blocks b WHERE b.tenant_id = f.tenant_id
    AND (b.kind = 'tenant' OR (b.kind = 'owner' AND b.owner_id = f.owner_id)
      OR (b.kind = 'thread' AND b.thread_id = f.thread_id)))`;

/** Another fence row of the same tenant, owner and thread (`f` the row): what still locates the thread for the owner. */
const SIBLING = `EXISTS (SELECT 1 FROM agboss_tree_fences s WHERE s.tenant_id = f.tenant_id
  AND s.owner_id = f.owner_id AND s.thread_id = f.thread_id
  AND s.root_execution_id <> f.root_execution_id)`;

interface Position {
  readonly endedAt: number;
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** Where the last look stopped: the next goes on from there, so rows the look kept never starve the ones behind them. */
export interface FenceGcCursor {
  position?: Position | undefined;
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

/** The question for the stores, and whether the look relied on another row of the thread (the thread not asked). */
function questionOf(
  connection: SqliteConnection,
  row: CandidateRow,
): { readonly tree: ProbedTree; readonly reliesOnSibling: boolean } {
  const { database } = connection;
  const executionIds = database
    .prepare("SELECT execution_id FROM execution_ids WHERE tenant_id = ? AND root_execution_id = ?")
    .all(row.tenant_id, row.root_execution_id)
    .map((found) => String(found.execution_id));
  const base = { tenantId: row.tenant_id, rootExecutionId: row.root_execution_id, executionIds };
  // a row without an owner locates no thread for one (an owner's erasure reads the threads of its own rows only)
  if (row.owner_id === null || row.thread_id === null)
    return { tree: base, reliesOnSibling: false };
  const sibling =
    database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences f
         WHERE f.tenant_id = ? AND f.root_execution_id = ? AND ${SIBLING}`,
      )
      .get(row.tenant_id, row.root_execution_id) !== undefined;
  return sibling
    ? { tree: base, reliesOnSibling: true }
    : { tree: { ...base, threadId: row.thread_id }, reliesOnSibling: false };
}

/** The row removed in one transaction, only while it is still what the look found; whether it was. */
function removed(
  connection: SqliteConnection,
  row: CandidateRow,
  look: { readonly cutoff: number; readonly reliesOnSibling: boolean },
): boolean {
  return connection.transaction(() => {
    const still = connection.database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences f WHERE f.tenant_id = ? AND f.root_execution_id = ?
         AND f.lease_ended_at = ? AND ${COLLECTABLE} ${look.reliesOnSibling ? `AND ${SIBLING}` : ""}`,
      )
      .get(row.tenant_id, row.root_execution_id, row.lease_ended_at, look.cutoff);
    if (still === undefined) return false;
    // #1689 review: the root's id row says its fence row went — else the fence row stays
    const tree = { tenantId: row.tenant_id, rootExecutionId: row.root_execution_id };
    if (!markedFenceCollected(connection.database, tree)) return false;
    connection.database
      .prepare("DELETE FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?")
      .run(row.tenant_id, row.root_execution_id);
    return true;
  });
}

/**
 * The trees whose fence row this ask removed, at most `limit`, of ONE page of candidates (#1689 review): the cursor keeps
 * where it stopped, so the sweep's budget is checked between pages and a page of rows the stores still hold never keeps
 * the look busy; a short page means every candidate was read, and the next ask starts over.
 */
export async function deleteCollectableFences(
  connection: SqliteConnection,
  look: {
    readonly cutoff: Date;
    readonly limit: number;
    readonly holdsData: HoldsData;
    readonly cursor: FenceGcCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const cutoff = look.cutoff.getTime();
  const gone: ExecutionTree[] = [];
  const after = look.cursor.position;
  const page = await connection.serve(() =>
    candidatesOf(connection, cutoff, after, Math.min(look.limit, CANDIDATES_PER_READ)),
  );
  for (const row of page) {
    // the next ask goes on after the last candidate this one decided, never past one it did not reach
    look.cursor.position = {
      endedAt: row.lease_ended_at,
      tenantId: row.tenant_id,
      rootExecutionId: row.root_execution_id,
    };
    const { tree, reliesOnSibling } = await connection.serve(() => questionOf(connection, row));
    if (await look.holdsData(tree)) continue;
    if (await connection.serve(() => removed(connection, row, { cutoff, reliesOnSibling })))
      gone.push({ tenantId: row.tenant_id, rootExecutionId: row.root_execution_id });
  }
  if (page.length < Math.min(look.limit, CANDIDATES_PER_READ)) look.cursor.position = undefined;
  return gone;
}
