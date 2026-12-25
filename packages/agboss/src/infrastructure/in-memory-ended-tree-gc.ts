import type { EndedTree } from "./execution-audit-log.repository.js";
import type { IsSweepOver } from "./expiry.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { forgetTreeRefusalsIn } from "./in-memory-wake-refusals.js";
import { treeKeyOf, type ExecutionLeaseRow, type InMemoryDatabase } from "./in-memory-database.js";
import { compareText } from "./in-memory-erase.js";
import { isOpenRoot } from "./root-queue-results.js";
import { inMemoryTreeOfLease, markedInMemoryLeaseEnded } from "./in-memory-erasure-reach.js";

/**
 * The lease rows of ended trees (#1661), in memory: what `sqlite-ended-tree-gc.ts` does on a file — a tree whose lease was
 * released before the cutoff, neither erased nor held, loses its lease row; a retired lease stays. Its fence row and execution
 * ids stay; the fence row is stamped with when the lease ended and goes only by the GC of fence rows (#1689). A child's lease
 * is keyed by the child's id: "ended", "held" and "erased" are its root's, and a key its tenant never claimed stays.
 */

/** The tree the lease's execution belongs to while neither erased nor held (its root's fence row), else `undefined`. */
function plainTreeOf(
  database: InMemoryDatabase,
  { lease }: ExecutionLeaseRow,
): ExecutionTree | undefined {
  const tree = inMemoryTreeOfLease(database, lease);
  if (tree === undefined) return undefined;
  const fence = database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  return fence?.erasedAt === undefined && fence?.hold === undefined ? tree : undefined;
}

/** Whether a worker may still take the tree's root: its queue row waits, is parked (#1890) or runs. A save may land after `isEnded` was asked. */
function isQueued(database: InMemoryDatabase, tree: ExecutionTree): boolean {
  const row = database.rootQueue.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  return row !== undefined && isOpenRoot(row);
}

/** The lease row removed, only while it is still what the look found; whether it was. */
function removed(database: InMemoryDatabase, key: string, row: ExecutionLeaseRow): boolean {
  // the look took time: the row must still be what it was
  if (database.executionLeases.get(key) !== row) return false;
  const tree = plainTreeOf(database, row);
  if (tree === undefined || isQueued(database, tree)) return false;
  // #1689 review: the last token is kept first, so the key is never taken again — else the lease row stays
  if (!markedInMemoryLeaseEnded(database, row.lease, row.lease.token)) return false;
  database.executionLeases.delete(key);
  // #1689: the fence row learns when its root's lease ended — what the GC of fence rows counts its horizon from (a child's
  // key is no fence row's: the tree has one, its root's)
  const fence = database.treeFences.get(key);
  if (fence !== undefined)
    database.treeFences.set(key, { ...fence, leaseEndedAt: row.lease.expiresAt.getTime() });
  return true;
}

/** The most candidates one ask decides, as `sqlite-ended-tree-gc.ts`. */
const CANDIDATES_PER_ASK = 1000;

/** Where the last look stopped: the next goes on after it, so trees the look kept never starve the ones behind them. */
export interface InMemoryEndedTreeCursor {
  position?: { readonly expiresAt: number; readonly key: string } | undefined;
}

const isAfter = (
  [key, { lease }]: readonly [string, ExecutionLeaseRow],
  { position }: InMemoryEndedTreeCursor,
): boolean => {
  const at = lease.expiresAt.getTime();
  return (
    position === undefined ||
    at > position.expiresAt ||
    (at === position.expiresAt && key > position.key)
  );
};

export async function deleteInMemoryEndedTrees(
  database: InMemoryDatabase,
  look: {
    readonly cutoff: Date;
    readonly limit: number;
    readonly isEnded: EndedTree;
    readonly isOver?: IsSweepOver | undefined;
    readonly cursor: InMemoryEndedTreeCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const gone: ExecutionTree[] = [];
  const due = [...database.executionLeases]
    .filter(
      ([, row]) =>
        row.released &&
        row.isRetired !== true &&
        row.lease.expiresAt.getTime() < look.cutoff.getTime(),
    )
    .filter((entry) => isAfter(entry, look.cursor))
    .sort(
      ([keyA, a], [keyB, b]) =>
        a.lease.expiresAt.getTime() - b.lease.expiresAt.getTime() || compareText(keyA, keyB),
    );
  let decided = 0;
  for (const [key, row] of due) {
    // at least one candidate is decided per look; the next look goes on after the last one
    if (gone.length >= look.limit || decided >= CANDIDATES_PER_ASK) return gone;
    if (decided > 0 && look.isOver?.() === true) return gone;
    decided += 1;
    look.cursor.position = { expiresAt: row.lease.expiresAt.getTime(), key };
    // read at its turn: the earlier ones took time
    const tree = plainTreeOf(database, row);
    if (tree === undefined || !(await look.isEnded(tree))) continue;
    if (!removed(database, key, row)) continue;
    forgetTreeRefusalsIn(database, tree);
    gone.push({ tenantId: row.lease.tenantId, rootExecutionId: row.lease.rootExecutionId });
  }
  // every candidate was read: the next look starts over
  look.cursor.position = undefined;
  return gone;
}
