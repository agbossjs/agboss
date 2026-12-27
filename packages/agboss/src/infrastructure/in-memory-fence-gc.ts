import type { ExecutionTree } from "./execution-tree.repository.js";
import { isStartBlockedInMemory } from "./in-memory-start-blocks.js";
import { isForkedByLiving } from "./in-memory-fork-claims.js";
import {
  treeKeyOf,
  treeOfKey,
  type InMemoryDatabase,
  type TreeFenceRow,
} from "./in-memory-database.js";
import type { HoldsDataOfEach, ProbedTree } from "./tree-data-probe.js";
import { CLOSED_UNUSED } from "./tree-gone.js";
import {
  inMemoryTreeOfLease,
  liftStaleMarks,
  isInMemoryMarkedBy,
  markInMemoryFenceCollected,
  settleInMemoryFenceCollected,
  unmarkInMemoryFenceCollected,
} from "./in-memory-erasure-reach.js";
import type { IsSweepOver } from "./expiry.js";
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

/** Whether the row's lease ended before `cutoff`, and neither an erasure nor a hold needs the row. */
const isAtRestBefore = ({ leaseEndedAt, erasedAt, hold }: TreeFenceRow, cutoff: number): boolean =>
  leaseEndedAt !== undefined &&
  leaseEndedAt < cutoff &&
  erasedAt === undefined &&
  hold === undefined;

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
  if (fence === undefined || !isAtRestBefore(fence, cutoff)) return undefined;
  // its lease row gone, as SQLite's candidates (a lease store that forgot the tree's end could have one back)
  if (database.executionLeases.has(key) || leased.has(key)) return undefined;
  if (isForkedByLiving(database, key)) return undefined;
  const { tenantId } = treeOfKey(key);
  const keys = { tenantId, ownerId: fence.ownerId, threadId: fence.threadId };
  return isStartBlockedInMemory(database, keys) ? undefined : fence;
}

/** Whether another row of the same tenant, owner and thread is there, one of `but` aside. */
function hasSibling(
  database: InMemoryDatabase,
  key: string,
  fence: TreeFenceRow,
  // Stryker disable next-line ArrayDeclaration: equivalent — sentinel string never matches a tenantId\0rootExecutionId key
  but: readonly string[] = [],
): boolean {
  const { tenantId } = treeOfKey(key);
  return [...database.treeFences].some(
    ([other, row]) =>
      other !== key &&
      !but.includes(other) &&
      treeOfKey(other).tenantId === tenantId &&
      row.ownerId === fence.ownerId &&
      row.threadId === fence.threadId,
  );
}

/**
 * The question for the stores, and whether the look relied on another row of the thread. `earlier`: the rows of the page
 * before this one — they may go first, so none of them counts as the row that still locates the thread.
 */
function questionOf(
  database: InMemoryDatabase,
  key: string,
  fence: TreeFenceRow,
  earlier: readonly string[],
): { readonly tree: ProbedTree; readonly reliesOnSibling: boolean } {
  const { tenantId, rootExecutionId } = treeOfKey(key);
  const executionIds = [...database.executionIds].flatMap(([id, root]) =>
    root === rootExecutionId ? [id] : [],
  );
  const isUnused = database.treeEnds.get(key)?.endedToken === CLOSED_UNUSED;
  const base = { tenantId, rootExecutionId, executionIds, ...(isUnused ? { isUnused } : {}) };
  // a row of no owner locates no thread for one (an owner's erasure reads the threads of its own rows only)
  const thread = fence.ownerId === undefined ? undefined : fence.threadId;
  const reliesOnSibling = thread !== undefined && hasSibling(database, key, fence, earlier);
  return { tree: reliesOnSibling ? base : { ...base, threadId: thread }, reliesOnSibling };
}

/** A row of the page as it was marked. */
interface MarkedRow {
  readonly key: string;
  readonly position: NonNullable<InMemoryFenceGcCursor["position"]>;
  readonly tree: ProbedTree;
  readonly reliesOnSibling: boolean;
  readonly mark: number;
}

/**
 * One row settled in one synchronous step: removed while the stores hold nothing, the mark is still this sweep's and the row
 * is still one that may go (and the row of the thread the look relied on is there) — else this sweep's mark lifted (never
 * another's) and the row kept.
 */
function isSettledGone(
  database: InMemoryDatabase,
  { key, tree, reliesOnSibling, mark }: MarkedRow,
  look: { readonly cutoff: number; readonly isHeld: boolean },
): boolean {
  const now = collectableRow(database, key, look.cutoff);
  const isGoing =
    !look.isHeld &&
    isInMemoryMarkedBy(database, tree, mark) &&
    now !== undefined &&
    (!reliesOnSibling || hasSibling(database, key, now));
  if (!isGoing) {
    unmarkInMemoryFenceCollected(database, tree, mark);
    return false;
  }
  database.treeFences.delete(key);
  settleInMemoryFenceCollected(database, tree);
  return true;
}

/** The page settled, each row by its answer; a row without one was not asked about: its mark is lifted. The trees that went. */
const settledPage = (
  database: InMemoryDatabase,
  page: readonly MarkedRow[],
  look: { readonly cutoff: number; readonly answers: readonly boolean[] },
): readonly ExecutionTree[] =>
  page.flatMap((marked, at) => {
    const isHeld = look.answers[at] !== false;
    if (!isSettledGone(database, marked, { cutoff: look.cutoff, isHeld })) return [];
    const { tenantId, rootExecutionId } = marked.tree;
    return [{ tenantId, rootExecutionId }];
  });

/** What the stores answer about the marked page; a store that fails has every mark of the page lifted, and fails the ask. */
async function answersOf(
  database: InMemoryDatabase,
  page: readonly MarkedRow[],
  look: { readonly cutoff: number; readonly holdsData: HoldsDataOfEach },
): Promise<readonly boolean[]> {
  try {
    return await look.holdsData(page.map(({ tree }) => tree));
  } catch (error) {
    // Stryker disable next-line ArrayDeclaration: equivalent — `settledPage` tests `answers[at] !== false`, which is true for `"Stryker was here"` just as for `undefined`
    settledPage(database, page, { cutoff: look.cutoff, answers: [] });
    throw error;
  }
}

/** A page of candidates: marked in one step, asked about at once, settled in another. */
const CANDIDATES_PER_READ = 100;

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

/** The next page of candidates in the order of their lease's end, each marked (#1689 re-review): a payload write of the trees is refused from here on. */
function markedPage(
  database: InMemoryDatabase,
  { cutoff, now }: { readonly cutoff: number; readonly now: number },
  after: InMemoryFenceGcCursor["position"],
  size: number,
): readonly MarkedRow[] {
  const leased = leasedTreesOf(database);
  const page = [...database.treeFences]
    .filter((entry) => isAfter(entry, after))
    .filter(([key]) => collectableRow(database, key, cutoff, leased) !== undefined)
    .sort(
      ([keyA, a], [keyB, b]) =>
        (a.leaseEndedAt ?? 0) - (b.leaseEndedAt ?? 0) || compareText(keyA, keyB),
    )
    .slice(0, size);
  return page.map(([key, fence], at) => {
    const earlier = page.slice(0, at).map(([other]) => other);
    const question = questionOf(database, key, fence, earlier);
    const mark = markInMemoryFenceCollected(database, question.tree, now);
    return { key, position: { endedAt: fence.leaseEndedAt ?? 0, key }, mark, ...question };
  });
}

/** Where the next ask goes on: after the last row the stores answered about; from the start once every candidate was read. */
const positionAfter = (
  page: readonly MarkedRow[],
  answered: number,
  look: { readonly size: number; readonly after: InMemoryFenceGcCursor["position"] },
): InMemoryFenceGcCursor["position"] => {
  if (answered < page.length) return page[answered - 1]?.position ?? look.after;
  // Stryker disable next-line OptionalChaining: equivalent — when page.length >= look.size (>= 1), page.at(-1) is defined
  return page.length < look.size ? undefined : page.at(-1)?.position;
};

/** The trees whose fence row this ask removed, page after page, as `sqlite-fence-gc.ts` does. */
export async function deleteInMemoryCollectableFences(
  database: InMemoryDatabase,
  look: {
    readonly cutoff: Date;
    /** The store's time. */
    readonly now: () => Date;
    readonly limit: number;
    readonly holdsData: HoldsDataOfEach;
    readonly isOver?: IsSweepOver | undefined;
    readonly cursor: InMemoryFenceGcCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const { cursor, holdsData } = look;
  const cutoff = look.cutoff.getTime();
  const now = () => look.now().getTime();
  liftStaleMarks(database, now());
  const gone: ExecutionTree[] = [];
  // every page is a full one: a store that lists a folder is asked as seldom as it can be
  const size = Math.min(look.limit, CANDIDATES_PER_READ);
  do {
    const after = cursor.position;
    const page = markedPage(database, { cutoff, now: now() }, after, size);
    // Stryker disable next-line UnaryOperator: equivalent — overwritten by positionAfter below unless page.length === 0, where both return undefined
    cursor.position = page.at(-1)?.position;
    if (page.length === 0) return gone;
    const answers = await answersOf(database, page, { cutoff, holdsData });
    const went = settledPage(database, page, { cutoff, answers });
    gone.push(...went);
    cursor.position = positionAfter(page, answers.length, { size, after });
    // the budget is over, or every candidate was read
    if (answers.length < size) return gone;
    // a page the stores hold whole: the rows are asked about a page a look, never all of them at every one
    if (went.length === 0) return gone;
  } while (gone.length + size <= look.limit && look.isOver?.() === false);
  return gone;
}
