import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { ExecutionLeaseRow, InMemoryDatabase } from "./in-memory-database.js";
import { markedInMemoryLeaseEnded } from "./in-memory-erasure-reach.js";

/**
 * The lease rows of ended trees (#1661), in memory: what `sqlite-ended-tree-gc.ts` does on a file — a tree whose lease was
 * released before the cutoff, neither erased nor held, loses its lease row; a retired lease stays. Its fence row and execution
 * ids stay; the fence row is stamped with when the lease ended and goes only by the GC of fence rows (#1689).
 */
/** The lease row removed, only while it is still what the look found; whether it was. */
function removed(database: InMemoryDatabase, key: string, row: ExecutionLeaseRow): boolean {
  // the look took time: the row must still be what it was
  const fence = database.treeFences.get(key);
  if (database.executionLeases.get(key) !== row) return false;
  if (fence?.erasedAt !== undefined || fence?.hold !== undefined) return false;
  // #1689 review: the last token is kept first, so the tree is never taken again — else the lease row stays
  if (!markedInMemoryLeaseEnded(database, row.lease, row.lease.token)) return false;
  database.executionLeases.delete(key);
  // #1689: the fence row learns when its lease ended — what the GC of fence rows counts its horizon from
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
    .filter(([key, row]) => {
      const fence = database.treeFences.get(key);
      return (
        row.released &&
        row.isRetired !== true &&
        row.lease.expiresAt.getTime() < look.cutoff.getTime() &&
        fence?.erasedAt === undefined &&
        fence?.hold === undefined
      );
    })
    .sort(([, a], [, b]) => a.lease.expiresAt.getTime() - b.lease.expiresAt.getTime());
  for (const [key, row] of due) {
    if (gone.length >= look.limit) break;
    const tree = { tenantId: row.lease.tenantId, rootExecutionId: row.lease.rootExecutionId };
    if (!(await look.isEnded(tree))) continue;
    if (removed(database, key, row)) gone.push(tree);
  }
  return gone;
}
