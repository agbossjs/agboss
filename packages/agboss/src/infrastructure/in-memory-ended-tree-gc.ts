import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { InMemoryDatabase } from "./in-memory-database.js";

/**
 * The lease rows of ended trees (#1661), in memory: what `sqlite-ended-tree-gc.ts` does on a file — a tree whose lease was
 * released before the cutoff, neither erased nor held, loses its lease row; a retired lease stays. Its fence row and execution
 * ids stay; the fence row is stamped with when the lease ended and goes only by the GC of fence rows (#1689).
 */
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
    // the look took time: the row must still be what it was
    const now = database.executionLeases.get(key);
    const fence = database.treeFences.get(key);
    if (now !== row || fence?.erasedAt !== undefined || fence?.hold !== undefined) continue;
    database.executionLeases.delete(key);
    // #1689: the fence row learns when its lease ended — what the GC of fence rows counts its horizon from
    if (fence !== undefined)
      database.treeFences.set(key, { ...fence, leaseEndedAt: row.lease.expiresAt.getTime() });
    gone.push(tree);
  }
  return gone;
}
