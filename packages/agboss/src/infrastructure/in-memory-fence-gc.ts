import type { ExecutionTree } from "./execution-tree.repository.js";
import { isStartBlockedInMemory } from "./in-memory-erasure.js";
import {
  treeKeyOf,
  treeOfKey,
  type InMemoryDatabase,
  type TreeFenceRow,
} from "./in-memory-database.js";
import type { HoldsData, ProbedTree } from "./tree-data-probe.js";
import { randomInt } from "node:crypto";
import {
  inMemoryTreeOfLease,
  isInMemoryMarkedBy,
  markInMemoryFenceCollected,
  unmarkInMemoryFenceCollected,
} from "./in-memory-erasure-reach.js";
import { compareText } from "./in-memory-erase.js";

/**
 * The GC of the trees' fence rows in memory (#1689): what `sqlite-fence-gc.ts` does on a file — a row whose lease ended
 * before the cutoff, whose lease row is gone, neither erased nor held nor blocked by an unfinished erasure, goes once no
 * store holds data of its tree and, when it is the last row of its owner and thread, of its thread. Checked again, in the
 * synchronous step that removes it, after the stores were asked.
 */

/**
 * The trees (by key) an execution of which has a lease row that is not retired: a child on another instance leases by its own
 * id, and its writes read the marks of its root's fence row.
 */
const leasedTreesOf = (database: InMemoryDatabase): ReadonlySet<string> =>
  new Set(
    [...database.executionLeases.values()].flatMap(({ lease, isRetired }) => {
      const tree = isRetired === true ? undefined : inMemoryTreeOfLease(database, lease);
      return tree === undefined ? [] : [treeKeyOf(tree.tenantId, tree.rootExecutionId)];
    }),
  );

/**
 * The row of `key` when it may go at `cutoff` (ms), else `undefined`: the look's test and the removal's. Its lease row is
 * gone — the lease sweep stamps `leaseEndedAt` as it removes it, and a take of the tree is refused from then on.
 */
function collectableRow(
  database: InMemoryDatabase,
  key: string,
  cutoff: number,
  leased = leasedTreesOf(database),
): TreeFenceRow | undefined {
  const fence = database.treeFences.get(key);
  if (fence?.leaseEndedAt === undefined || fence.leaseEndedAt >= cutoff) return undefined;
  if (fence.erasedAt !== undefined || fence.hold !== undefined) return undefined;
  // its lease row gone, as SQLite's candidates (a lease store that forgot the tree's end could have one back)
  if (database.executionLeases.has(key)) return undefined;
  if (leased.has(key)) return undefined;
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

/**
 * The collection settled in one synchronous step: the row removed while the stores hold nothing, the mark is still this
 * sweep's and the row is still one that may go (and the row of the thread the look relied on is there) — else this
 * sweep's mark lifted (never another's) and the row kept.
 */
function settled(
  database: InMemoryDatabase,
  { key, tree }: { readonly key: string; readonly tree: ProbedTree },
  look: {
    readonly cutoff: number;
    readonly reliesOnSibling: boolean;
    readonly isHeld: boolean;
    readonly mark: number;
  },
): boolean {
  const now = collectableRow(database, key, look.cutoff);
  const isGoing =
    !look.isHeld &&
    isInMemoryMarkedBy(database, tree, look.mark) &&
    now !== undefined &&
    (!look.reliesOnSibling || hasSibling(database, key, now));
  if (!isGoing) {
    unmarkInMemoryFenceCollected(database, tree, look.mark);
    return false;
  }
  database.treeFences.delete(key);
  return true;
}

/** What the stores answer once the tree is marked; a store that fails lifts this sweep's mark and fails the ask. */
async function heldAfterMark(
  database: InMemoryDatabase,
  { tree, mark }: { readonly tree: ProbedTree; readonly mark: number },
  ask: HoldsData,
): Promise<boolean> {
  try {
    return await ask(tree);
  } catch (error) {
    unmarkInMemoryFenceCollected(database, tree, mark);
    throw error;
  }
}

/** Above every sweep's mark (2^47). */
const MARK_RANGE = 140_737_488_355_328;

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
  const leased = leasedTreesOf(database);
  const page = [...database.treeFences]
    .filter((entry) => isAfter(entry, look.cursor.position))
    .filter(([key]) => collectableRow(database, key, cutoff, leased) !== undefined)
    .sort(
      ([keyA, a], [keyB, b]) =>
        (a.leaseEndedAt ?? 0) - (b.leaseEndedAt ?? 0) || compareText(keyA, keyB),
    )
    .slice(0, size);
  const gone: ExecutionTree[] = [];
  for (const [key, fence] of page) {
    look.cursor.position = { endedAt: fence.leaseEndedAt ?? 0, key };
    // an earlier candidate's stores took time: this row must still be one that may go
    const current = collectableRow(database, key, cutoff);
    if (current === undefined) continue;
    const { tree, reliesOnSibling } = questionOf(database, key, current);
    // #1689 re-review: marked before the stores are asked — a payload write of the tree is refused from here on
    const mark = randomInt(1, MARK_RANGE);
    markInMemoryFenceCollected(database, tree, mark);
    const isHeld = await heldAfterMark(database, { tree, mark }, look.holdsData);
    if (settled(database, { key, tree }, { cutoff, reliesOnSibling, isHeld, mark }))
      gone.push({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId });
  }
  // a short page: every candidate was read, the next ask starts over
  if (page.length < size) look.cursor.position = undefined;
  return gone;
}
