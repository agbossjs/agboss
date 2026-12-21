import type { ExecutionTree } from "./execution-tree.repository.js";
import { isStartBlockedInMemory } from "./in-memory-erasure.js";
import { treeOfKey, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import type { HoldsData, ProbedTree } from "./tree-data-probe.js";
import { markInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import { compareText } from "./in-memory-erase.js";

/**
 * The GC of the trees' fence rows in memory (#1689): what `sqlite-fence-gc.ts` does on a file — a row whose lease ended
 * before the cutoff, whose lease row is gone, neither erased nor held nor blocked by an unfinished erasure, goes once no
 * store holds data of its tree and, when it is the last row of its owner and thread, of its thread. Checked again, in the
 * synchronous step that removes it, after the stores were asked.
 */

/**
 * The row of `key` when it may go at `cutoff` (ms), else `undefined`: the look's test and the removal's. Its lease row is
 * gone — the lease sweep stamps `leaseEndedAt` as it removes it, and a take of the tree is refused from then on.
 */
function collectableRow(
  database: InMemoryDatabase,
  key: string,
  cutoff: number,
): TreeFenceRow | undefined {
  const fence = database.treeFences.get(key);
  if (fence?.leaseEndedAt === undefined || fence.leaseEndedAt >= cutoff) return undefined;
  if (fence.erasedAt !== undefined || fence.hold !== undefined) return undefined;
  const { tenantId } = treeOfKey(key);
  const keys = { tenantId, ownerId: fence.ownerId, threadId: fence.threadId };
  return isStartBlockedInMemory(database, keys) ? undefined : fence;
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
  // a row of no owner locates no thread for one (an owner's erasure reads the threads of its own rows only)
  const thread = fence.ownerId === undefined ? undefined : fence.threadId;
  const reliesOnSibling = thread !== undefined && hasSibling(database, key, fence);
  return { tree: reliesOnSibling ? base : { ...base, threadId: thread }, reliesOnSibling };
}

/** The row removed, only while it is still what the look found and the row of the thread it relied on is there. */
function removed(
  database: InMemoryDatabase,
  { key, tree }: { readonly key: string; readonly tree: ProbedTree },
  look: { readonly cutoff: number; readonly reliesOnSibling: boolean },
): boolean {
  // the stores took time: the row must still be one that may go (still there, not erased, held or blocked)
  const now = collectableRow(database, key, look.cutoff);
  if (now === undefined) return false;
  if (look.reliesOnSibling && !hasSibling(database, key, now)) return false;
  // #1689 review: the tree's end says its fence row went
  markInMemoryFenceCollected(database, tree);
  database.treeFences.delete(key);
  return true;
}

/** The most candidates one ask reads (#1689 review): the sweep's budget is checked between asks. */
const CANDIDATES_PER_ASK = 100;

/** Where the last ask stopped: the next goes on after it, so rows the stores keep never starve the ones behind them. */
export interface InMemoryFenceGcCursor {
  position?: { readonly endedAt: number; readonly key: string } | undefined;
}

const isAfter = (
  [key, fence]: readonly [string, TreeFenceRow],
  position: InMemoryFenceGcCursor["position"],
): boolean =>
  position === undefined ||
  (fence.leaseEndedAt ?? 0) > position.endedAt ||
  ((fence.leaseEndedAt ?? 0) === position.endedAt && key > position.key);

/** The trees whose fence row this ask removed, of one page of candidates in the order of their lease's end. */
export async function deleteInMemoryCollectableFences(
  database: InMemoryDatabase,
  look: {
    readonly cutoff: Date;
    readonly limit: number;
    readonly holdsData: HoldsData;
    readonly cursor: InMemoryFenceGcCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const cutoff = look.cutoff.getTime();
  const size = Math.min(look.limit, CANDIDATES_PER_ASK);
  const page = [...database.treeFences]
    .filter((entry) => isAfter(entry, look.cursor.position))
    .filter(([key]) => collectableRow(database, key, cutoff) !== undefined)
    .sort(
      ([keyA, a], [keyB, b]) =>
        (a.leaseEndedAt ?? 0) - (b.leaseEndedAt ?? 0) || compareText(keyA, keyB),
    )
    .slice(0, size);
  const gone: ExecutionTree[] = [];
  for (const [key, fence] of page) {
    look.cursor.position = { endedAt: fence.leaseEndedAt ?? 0, key };
    const { tree, reliesOnSibling } = questionOf(database, key, fence);
    if (await look.holdsData(tree)) continue;
    if (removed(database, { key, tree }, { cutoff, reliesOnSibling }))
      gone.push({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId });
  }
  // a short page: every candidate was read, the next ask starts over
  if (page.length < size) look.cursor.position = undefined;
  return gone;
}
