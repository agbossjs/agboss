import { targetOf } from "../app/store-call-bound.js";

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
}

/**
 * What a store answers (#1689): `true` while it keeps a row an erasure would act on — deleted, tombstoned or cleared — whose
 * `Root` key is the tree's root, whose `Execution` key is one of its executions, or (asked with a thread) whose `Thread` key is
 * the thread. Rows an erasure keeps as they are (`ErasureAction.Keep`: ids, marks, amounts) are no data of the tree.
 */
export interface TreeDataProbe {
  /** Whether the store still keeps data of the tree (or of the thread asked): `true` keeps the tree's fence row. */
  holdsDataOf(tree: ProbedTree): Promise<boolean>;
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
  stores: Readonly<Record<string, object>>,
  tree: ProbedTree,
): Promise<boolean> {
  for (const store of Object.values(stores)) {
    const target = targetOf(store);
    if (!isTreeDataProbe(target)) return true;
    if (await target.holdsDataOf(tree)) return true;
  }
  return false;
}

/** What the GC of fence rows asks before it removes one (#1689): whether any store holds data of the tree. */
export type HoldsData = (tree: ProbedTree) => Promise<boolean>;
