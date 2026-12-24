import { z } from "zod";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { HoldsData, ProbedTree } from "../tree-data-probe.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { randomInt } from "node:crypto";
import { isMarkedBy, markFenceCollected, unmarkFenceCollected } from "./sqlite-erasure-trees.js";

/**
 * The GC of the trees' fence rows on a SQLite file (#1689, decision C). A fence row (`agboss_tree_fences`) is the locator an
 * erasure by owner or thread finds a tree's rows by, and — for an owner — the threads its trees ran in. It goes only when
 * removing it changes nothing an erasure finds:
 *
 * - its lease ended before the cutoff (`lease_ended_at`, stamped by the sweep that removed the lease row) and no lease row is
 *   back — so no holder or takeover is live, and a late write of the tree meets no lease and is refused; nor has any other
 *   execution of the tree a lease row that is not retired (3): a child on another instance leases by its own id, and its
 *   writes read the marks of this row;
 * - it is neither erased nor held (P9: those stay for good), and no unfinished erasure blocks its keys;
 * - no store holds data of the tree (its root, any of its executions), and — when it carries an owner and a thread — either
 *   another row of the same tenant, owner and thread is left after it goes, or no store holds data of the thread.
 *
 * The execution ids are never removed. The tree is marked, and the question put together, in one transaction — an execution
 * claimed later is refused its payload writes by the mark. The stores are asked outside it; the removal checks again inside it that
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
  AND NOT EXISTS (SELECT 1 FROM execution_ids i JOIN execution_leases c
    ON c.tenant_id = i.tenant_id AND c.root_execution_id = i.execution_id AND c.released <> 3
    WHERE i.tenant_id = f.tenant_id AND i.root_execution_id = f.root_execution_id)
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
interface Question {
  readonly tree: ProbedTree;
  readonly reliesOnSibling: boolean;
}

/** The question about the row's tree, in the caller's transaction (the one that marks the tree). */
function questionOf(connection: SqliteConnection, row: CandidateRow): Question {
  const { database } = connection;
  const executionIds = database
    .prepare("SELECT execution_id FROM execution_ids WHERE tenant_id = ? AND root_execution_id = ?")
    .all(row.tenant_id, row.root_execution_id)
    .map((found) => String(found.execution_id));
  const base = { tenantId: row.tenant_id, rootExecutionId: row.root_execution_id, executionIds };
  // a row without an owner locates no thread for one (an owner's erasure reads the threads of its own rows only)
  const thread = row.owner_id === null ? null : row.thread_id;
  if (thread === null) return { tree: base, reliesOnSibling: false };
  const sibling =
    database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences f
         WHERE f.tenant_id = ? AND f.root_execution_id = ? AND ${SIBLING}`,
      )
      .get(row.tenant_id, row.root_execution_id) !== undefined;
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
         AND f.lease_ended_at = ? AND ${COLLECTABLE} ${look.reliesOnSibling ? `AND ${SIBLING}` : ""}`,
      )
      .get(row.tenant_id, row.root_execution_id, row.lease_ended_at, look.cutoff) !== undefined
  );
}

const treeOf = (row: CandidateRow): ExecutionTree => ({
  tenantId: row.tenant_id,
  rootExecutionId: row.root_execution_id,
});

/**
 * The tree marked as being collected (#1689 re-review), while its row is still a candidate: from here on a payload write of
 * the tree is refused, so what the stores answer next is all the tree will ever hold. The question is read in the same
 * transaction: an execution id claimed, or a sibling row gone, between the two would be missing from it. The sweep's own
 * mark, or `undefined` when the row is no candidate any more. Random: two instances' sweeps never share one.
 */
function marked(
  connection: SqliteConnection,
  row: CandidateRow,
  cutoff: number,
): (Question & { readonly mark: number }) | undefined {
  return connection.transaction(() => {
    if (!isStill(connection, row, { cutoff, reliesOnSibling: false })) return undefined;
    const mark = randomInt(1, MARK_RANGE);
    markFenceCollected(connection.database, treeOf(row), mark);
    return { ...questionOf(connection, row), mark };
  });
}

/** Above every mark (2^47): a safe integer, a 64-bit SQLite one. */
const MARK_RANGE = 140_737_488_355_328;

/**
 * The collection settled in one transaction: the row removed while the stores hold nothing, the mark is still this sweep's
 * and the row is still what the look found — else this sweep's mark lifted (never another's) and the row kept.
 */
function settled(
  connection: SqliteConnection,
  row: CandidateRow,
  look: {
    readonly cutoff: number;
    readonly reliesOnSibling: boolean;
    readonly isHeld: boolean;
    readonly mark: number;
  },
): boolean {
  return connection.transaction(() => {
    const tree = treeOf(row);
    const isGoing =
      !look.isHeld &&
      isMarkedBy(connection.database, tree, look.mark) &&
      isStill(connection, row, look);
    if (!isGoing) {
      unmarkFenceCollected(connection.database, tree, look.mark);
      return false;
    }
    connection.database
      .prepare("DELETE FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?")
      .run(row.tenant_id, row.root_execution_id);
    return true;
  });
}

/** This sweep's mark lifted in its own transaction (only while it is the sweep's and the row is there). */
const lifted = (connection: SqliteConnection, row: CandidateRow, mark: number): void => {
  connection.transaction(() => {
    unmarkFenceCollected(connection.database, treeOf(row), mark);
  });
};

/** What the stores answer about the tree once it is marked; a store that fails has `lift` lift the mark and fails the ask. */
async function heldAfterMark(
  ask: () => Promise<boolean>,
  lift: () => Promise<void>,
): Promise<boolean> {
  try {
    return await ask();
  } catch (error) {
    await lift();
    throw error;
  }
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
    const asked = await connection.serve(() => marked(connection, row, cutoff));
    if (asked === undefined) continue;
    const { tree, reliesOnSibling, mark } = asked;
    const isHeld = await heldAfterMark(
      () => look.holdsData(tree),
      () =>
        connection.serve(() => {
          lifted(connection, row, mark);
        }),
    );
    const decided = { cutoff, reliesOnSibling, isHeld, mark };
    if (await connection.serve(() => settled(connection, row, decided))) gone.push(treeOf(row));
  }
  if (page.length < Math.min(look.limit, CANDIDATES_PER_READ)) look.cursor.position = undefined;
  return gone;
}
