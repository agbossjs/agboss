import { targetOf } from "../app/store-call-bound.js";
import type { IsSweepOver } from "./expiry.js";

export type { IsSweepOver };

/**
 * Whether a store still holds data of an ended tree (#1689, decision C): the question the GC of the trees' fence rows asks
 * every store an erasure reaches before it deletes a fence row (`agboss_tree_fences`). A fence row is the locator an erasure by
 * owner or thread finds a tree's rows by — and, for an owner, the threads the tree ran in — so it goes only once no store
 * holds a row it locates. The built-in stores answer from their data map (the same keys their erasure selects by); a store
 * without the probe counts as holding, and the GC of the whole application stops (`retention.fence-gc-blocked-by-store`).
 */

/** The tree a store is asked about: its keys, every execution id of it, and — when the fence is a thread's last locator — the thread. */
export interface ProbedTree {
  /** The tree's tenant: a row of another tenant is never its data. */
  readonly tenantId: string;
  /** The tree's root execution id: what a `Root` key holds. */
  readonly rootExecutionId: string;
  /** Every execution id of the tree (its root, its children, recursion levels and attempts): what an `Execution` key holds. */
  readonly executionIds: readonly string[];
  /**
   * The thread the fence locates for its owner, asked only when no other fence of the same owner and thread is left: a row of
   * that thread (by its `Thread` key, whatever its tree) is then data the fence is the only way to.
   */
  readonly threadId?: string | undefined;
  /** The root's id was closed as unused (`closeUnusedExecutionId`): nothing ever ran under it, so no application is asked whether the tree was its own. */
  readonly isUnused?: boolean | undefined;
}

/**
 * What a store answers (#1689): `true` while it keeps a row an erasure would act on — deleted, tombstoned or cleared — whose
 * `Root` key is the tree's root, whose `Execution` key is one of its executions, or (asked with a thread) whose `Thread` key is
 * the thread. Rows an erasure keeps as they are (`ErasureAction.Keep`: ids, marks, amounts) are no data of the tree.
 */
export interface TreeDataProbe {
  /** Whether the store still keeps data of the tree (or of the thread asked): `true` keeps the tree's fence row. */
  holdsDataOf(tree: ProbedTree): Promise<boolean>;
  /**
   * The same for a page of trees at once, one answer per tree in their order: for a store that would read all it keeps for
   * each single tree (a folder of files). It reads once, after the call — the trees are marked by then, so an answer read
   * earlier would miss a write that landed in between.
   */
  holdsDataOfEach?(trees: readonly ProbedTree[]): Promise<readonly boolean[]>;
}

/** Whether `store` answers the probe. */
export const isTreeDataProbe = (store: unknown): store is TreeDataProbe =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "holdsDataOf") === "function";

/** The stores (by the application's name for them) that do not answer the probe: each one stops the GC of every fence row. */
export const fenceGcBlockersOf = (stores: Readonly<Record<string, object>>): readonly string[] =>
  Object.entries(stores)
    .filter(([, store]) => !isTreeDataProbe(targetOf(store)))
    .map(([name, store]) => `${name} (${targetOf(store).constructor.name})`);

/**
 * Whether any of `stores` holds data of the tree: each asked in turn, the first `true` ends it. A store without the probe
 * holds — the caller has refused the GC before it asks (`fenceGcBlockersOf`), so this is the fail-closed answer, never a skip.
 */
export async function anyHoldsDataOf(
  stores: Readonly<Record<string, object>> | readonly object[],
  tree: ProbedTree,
): Promise<boolean> {
  for (const store of Object.values(stores)) {
    const target = targetOf(store);
    if (!isTreeDataProbe(target)) return true;
    if (await target.holdsDataOf(tree)) return true;
  }
  return false;
}

/**
 * What the GC of fence rows asks before it removes a page of them (#1689): whether any store holds data of each tree, in
 * their order. Fewer answers than trees: the look's budget ran out, and the trees behind them were not asked about.
 */
export type HoldsDataOfEach = (trees: readonly ProbedTree[]) => Promise<readonly boolean[]>;

/** Whether `store` answers a whole page at once. */
const isPagedProbe = (store: object): store is Required<TreeDataProbe> =>
  isTreeDataProbe(store) && typeof Reflect.get(store, "holdsDataOfEach") === "function";

/**
 * `anyHoldsDataOf` for a page of marked trees. The stores that answer one tree at a time are asked tree by tree, `isOver`
 * read between them (one tree at least is decided); then each store that answers a page is asked once, about the trees no
 * other store holds.
 */
export async function heldTreesOf(
  stores: Readonly<Record<string, object>>,
  trees: readonly ProbedTree[],
  // Stryker disable next-line ArrowFunction: equivalent — the sole call site tests `answers.length > 0 && isOver()`, where `undefined` and `false` are both falsy
  isOver: IsSweepOver = () => false,
): Promise<readonly boolean[]> {
  const targets = Object.values(stores).map((store) => targetOf(store));
  const paged = targets.filter((store) => isPagedProbe(store));
  const single = targets.filter((store) => !isPagedProbe(store));
  const answers: boolean[] = [];
  for (const tree of trees) {
    if (answers.length > 0 && isOver()) break;
    answers.push(await anyHoldsDataOf(single, tree));
  }
  for (const store of paged) {
    const open = answers.flatMap((isHeld, at) => (isHeld ? [] : [at]));
    if (open.length === 0) break;
    const found = await store.holdsDataOfEach(trees.filter((_, at) => open.includes(at)));
    // an answer that is missing holds: a row goes only on a plain "no"
    for (const [nth, at] of open.entries()) answers[at] = found[nth] !== false;
  }
  return answers;
}
