import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { forgetTreeRefusalsIn } from "./in-memory-wake-refusals.js";

/**
 * The lease rows of ended trees (#1661), in memory: what `sqlite-ended-tree-gc.ts` does on a file — a tree whose lease was
 * released before the cutoff, neither erased nor held, loses its lease row; a retired lease stays. Its fence row and execution
 * ids stay: they are what an erasure finds the tree's data by (owner, thread, tenant).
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
    forgetTreeRefusalsIn(database, tree);
    gone.push(tree);
  }
  return gone;
}
