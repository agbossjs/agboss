import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type ExecutionLeaseRow, type InMemoryDatabase } from "./in-memory-database.js";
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

/** The lease row removed, only while it is still what the look found; whether it was. */
function removed(database: InMemoryDatabase, key: string, row: ExecutionLeaseRow): boolean {
  // the look took time: the row must still be what it was
  if (database.executionLeases.get(key) !== row) return false;
  if (plainTreeOf(database, row) === undefined) return false;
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

export async function deleteInMemoryEndedTrees(
  database: InMemoryDatabase,
  look: { readonly cutoff: Date; readonly limit: number; readonly isEnded: EndedTree },
): Promise<readonly ExecutionTree[]> {
  const gone: ExecutionTree[] = [];
  const due = [...database.executionLeases]
    .filter(
      ([, row]) =>
        row.released &&
        row.isRetired !== true &&
        row.lease.expiresAt.getTime() < look.cutoff.getTime(),
    )
    .sort(([, a], [, b]) => a.lease.expiresAt.getTime() - b.lease.expiresAt.getTime());
  for (const [key, row] of due) {
    if (gone.length >= look.limit) break;
    // read at its turn: the earlier ones took time
    const tree = plainTreeOf(database, row);
    if (tree === undefined || !(await look.isEnded(tree))) continue;
    if (removed(database, key, row))
      gone.push({ tenantId: row.lease.tenantId, rootExecutionId: row.lease.rootExecutionId });
  }
  return gone;
}
