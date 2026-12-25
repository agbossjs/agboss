import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { GivenUpWhy, whyGivenUp } from "./lease-abandon.js";
import type { TakeoverLimit } from "./takeover-limit.js";
import type { TreeMoveParts } from "./tree-move-types.js";
import { liftsOf, type TakeoverKeys } from "./takeover-streak.js";

/**
 * A death found by an instance that then gives the lease back without a pass (#1878), as one of a build that may not continue the tree does:
 * the next holder takes a free lease and does not see that anybody died. The death is written down before the release, and the next take that
 * counts pays it, once.
 */

/** The execution somebody died with, and the token that holder had. */
export interface DeadHolder {
  readonly tree: ExecutionTree;
  readonly executionId: string;
  readonly token: number;
}

/** How a death is judged: spared, or counted, and then whether the work of a fenced effect was too slow for its store call. */
export type DeathKind = "counted" | "slow" | "spared";

/**
 * A death is spared when its holder lives and gave the lease up for a store it could not reach, or when this instance saw a store fail others
 * too. Not when the holder says that its own work was too slow: that is known, and an outage beside it only guessed.
 */
export async function deathKindOf(
  trees: Pick<TakeoverKeys, "findByIdInTree">,
  limit: TakeoverLimit,
  holder: DeadHolder,
  own: readonly string[],
): Promise<DeathKind> {
  const why = await whyGivenUp(trees, holder);
  if (why === GivenUpWhy.SlowWork) return "slow";
  return why !== undefined || limit.outages?.explains(own) === true ? "spared" : "counted";
}

const owedKey = (executionId: string, lifts: number, index: number): string =>
  `@agboss/takeover-owed/${executionId}/${String(lifts)}/${String(index)}`;
const paidKey = (executionId: string, lifts: number, index: number): string =>
  `@agboss/takeover-paid/${executionId}/${String(lifts)}/${String(index)}`;

/** Writes the death of `holder` down for the next take that counts. */
export async function oweDeath(
  trees: TakeoverKeys,
  limit: TakeoverLimit | undefined,
  holder: DeadHolder,
): Promise<void> {
  if (limit === undefined) return;
  const { tree, executionId, token } = holder;
  const own = [tree.rootExecutionId, executionId];
  const value = { token, isSpared: (await deathKindOf(trees, limit, holder, own)) === "spared" };
  const lifts = await liftsOf(trees, tree);
  for (let index = 0; ; index += 1)
    if (await trees.saveIfAbsentInTree(tree, owedKey(executionId, lifts, index), value)) return;
}

/** A death nobody counted yet. */
export interface OwedDeath {
  readonly token: number;
  readonly isSpared: boolean;
  /** It is counted, or the tree goes on from where it was found (`owedDeathSettled`). */
  readonly paid: () => Promise<void>;
}

/** The last death written down since the last lift, unless it is paid: those before it are of a position the tree may have left. */
export async function owedDeathOf(
  trees: TakeoverKeys,
  { tree, executionId }: Pick<DeadHolder, "tree" | "executionId">,
): Promise<OwedDeath | undefined> {
  const lifts = await liftsOf(trees, tree);
  let last: unknown;
  let index = -1;
  for (;;) {
    const next = await trees.findByIdInTree(tree, owedKey(executionId, lifts, index + 1));
    if (next === undefined) break;
    last = next;
    index += 1;
  }
  if (typeof last !== "object" || last === null) return undefined;
  const paid = paidKey(executionId, lifts, index);
  if ((await trees.findByIdInTree(tree, paid)) !== undefined) return undefined;
  const { token, isSpared } = last as Partial<Record<string, unknown>>;
  return {
    token: Number(token),
    isSpared: isSpared === true,
    paid: async () => {
      await trees.saveIfAbsentInTree(tree, paid, true);
    },
  };
}

/** The token of a lease nobody held before; a store that begins higher is only asked for an owed death in vain. */
const FIRST_TOKEN = 1;

/** Whether nobody held the lease before, so that nobody can have died with it. */
export const isFirstLease = (lease: { readonly token: number } | undefined): boolean =>
  lease?.token === FIRST_TOKEN;

/**
 * An answer, an expiry or an unpause moves the tree of `lease` on and counts nothing: a death still owed is of the place it leaves. Left
 * unpaid it would be counted at a later one, and hold a tree that goes on well a death early.
 */
export async function owedDeathSettled(
  { deps, trees }: Pick<TreeMoveParts, "deps" | "trees">,
  tree: ExecutionTree,
  lease: Pick<HeldExecutionLease, "taken">,
): Promise<void> {
  if (deps.takeoverLimit === undefined || isFirstLease(lease.taken)) return;
  await (await owedDeathOf(trees, { tree, executionId: tree.rootExecutionId }))?.paid();
}
