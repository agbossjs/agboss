import type { ExecutionTree } from "./execution-tree.repository.js";
import { isStartBlockedInMemory } from "./in-memory-erasure.js";
import { treeOfKey, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import type { HoldsData, ProbedTree } from "./tree-data-probe.js";

/**
 * The GC of the trees' fence rows in memory (#1689): what `sqlite-fence-gc.ts` does on a file — a row whose lease ended
 * before the cutoff, whose lease row is gone, neither erased nor held nor blocked by an unfinished erasure, goes once no
 * store holds data of its tree and, when it is the last row of its owner and thread, of its thread. Checked again, in the
 * synchronous step that removes it, after the stores were asked.
 */

/** Whether the row of `key` may go at `cutoff` (ms): the look's test and the removal's. */
function isCollectable(database: InMemoryDatabase, key: string, cutoff: number): boolean {
  const fence = database.treeFences.get(key);
  if (fence?.leaseEndedAt === undefined || fence.leaseEndedAt >= cutoff) return false;
  if (fence.erasedAt !== undefined || fence.hold !== undefined) return false;
  if (database.executionLeases.has(key)) return false;
  const { tenantId } = treeOfKey(key);
  return !isStartBlockedInMemory(database, {
    tenantId,
    ownerId: fence.ownerId,
    threadId: fence.threadId,
  });
}

/** Whether another row of the same tenant, owner and thread is there. */
function hasSibling(database: InMemoryDatabase, key: string, fence: TreeFenceRow): boolean {
  const { tenantId } = treeOfKey(key);
  return [...database.treeFences].some(
    ([other, row]) =>
      other !== key &&
      treeOfKey(other).tenantId === tenantId &&
      row.ownerId === fence.ownerId &&
      row.threadId === fence.threadId,
  );
}

/** The question for the stores, and whether the look relied on another row of the thread. */
function questionOf(
  database: InMemoryDatabase,
  key: string,
  fence: TreeFenceRow,
): { readonly tree: ProbedTree; readonly reliesOnSibling: boolean } {
  const { tenantId, rootExecutionId } = treeOfKey(key);
  const executionIds = [...database.executionIds].flatMap(([id, root]) =>
    root === rootExecutionId ? [id] : [],
  );
  const base = { tenantId, rootExecutionId, executionIds };
  if (fence.ownerId === undefined || fence.threadId === undefined)
    return { tree: base, reliesOnSibling: false };
  return hasSibling(database, key, fence)
    ? { tree: base, reliesOnSibling: true }
    : { tree: { ...base, threadId: fence.threadId }, reliesOnSibling: false };
}

/** The trees whose fence row this look removed, at most `limit`. */
export async function deleteInMemoryCollectableFences(
  database: InMemoryDatabase,
  look: { readonly cutoff: Date; readonly limit: number; readonly holdsData: HoldsData },
): Promise<readonly ExecutionTree[]> {
  const cutoff = look.cutoff.getTime();
  const due = [...database.treeFences]
    .filter(([key]) => isCollectable(database, key, cutoff))
    .sort(([, a], [, b]) => (a.leaseEndedAt ?? 0) - (b.leaseEndedAt ?? 0));
  const gone: ExecutionTree[] = [];
  for (const [key, fence] of due) {
    if (gone.length >= look.limit) break;
    const { tree, reliesOnSibling } = questionOf(database, key, fence);
    if (await look.holdsData(tree)) continue;
    // the stores took time: the row must still be what it was, and the row of the thread the look relied on still there
    const now = database.treeFences.get(key);
    if (now === undefined || now.leaseEndedAt !== fence.leaseEndedAt) continue;
    if (!isCollectable(database, key, cutoff)) continue;
    if (reliesOnSibling && !hasSibling(database, key, now)) continue;
    database.treeFences.delete(key);
    gone.push({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId });
  }
  return gone;
}
