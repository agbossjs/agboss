import { placeOfEntry } from "../../flow/runtime/compensation/step-place.js";
import {
  keepUnknownEffects,
  type UnknownEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import {
  assertNoneUnknown,
  settledChildrenOf,
  type ChildrenSettling,
} from "../../flow/runtime/remote/children-settling.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "../app-deps.js";
import { runLossKept, runLostEffectsOf, type LostRun } from "../remote/child-losses.js";
import { withCallsTold } from "./calls-told.js";
import { runEffectsOf, type ChildEffects } from "../remote/effects-under-way.js";

/**
 * The losses of a root's own process (#1850): the steps of the root, and of the children that ran beside it in its process,
 * that were under way when the instance holding the tree was lost. As for a queued child (`child-losses.ts`), the take of the
 * lease after it writes them down, and a success after that settles them. One that was never run again — its launch or its
 * child was given up, its tree cancelled — or that ran again without a success is named before the tree ends, and holds it.
 */

/** The root as the run its instance held. */
const runOf = (deps: AppDeps, { tenantId, rootExecutionId }: ExecutionTree): LostRun => ({
  ...{ tenantId, rootExecutionId, executionId: rootExecutionId },
  workflow: deps.config.name,
});

/** What the tree's checkpoint says of the steps the root's process runs; `undefined`: it cannot be read. */
async function rootEffectsOf(
  deps: AppDeps,
  { tenantId, rootExecutionId }: ExecutionTree,
): Promise<ChildEffects | undefined> {
  const saver = deps.pause?.checkpointer;
  if (saver === undefined) return undefined;
  try {
    const queue = deps.remoteChildren?.queue;
    const rows =
      (await queue?.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId)) ?? [];
    const run = { thread: rootExecutionId, executionId: rootExecutionId, rootExecutionId };
    return await runEffectsOf(
      { deps, saver, tenantId, ...run },
      new Set(rows.map((row) => row.executionId)),
    );
  } catch {
    return undefined;
  }
}

/**
 * Writes down what the root's lost instance had under way: before anything else is done under the lease just taken. `isUnreadable`: too
 * many processes died reading the tree (#1878), so it is not read again, and the loss is one of any step.
 */
export async function rootLossKept(
  deps: AppDeps,
  tree: ExecutionTree,
  isUnreadable: boolean,
): Promise<void> {
  const { trees, outboundCalls } = deps.compensation ?? {};
  if (trees === undefined) return;
  const found = isUnreadable ? undefined : await rootEffectsOf(deps, tree);
  const underWay = await withCallsTold({ outboundCalls }, tree, found?.underWay ?? []);
  await runLossKept(trees, runOf(deps, tree), found && { ...found, underWay });
}

/** The steps of the root's losses nobody brought to a success since: not in the checkpoint, nor in this process's memory. */
async function rootLostEffectsOf(
  deps: AppDeps,
  tree: ExecutionTree,
): Promise<readonly UnknownEffect[]> {
  const { trees, registry } = deps.compensation ?? {};
  if (trees === undefined) return [];
  return runLostEffectsOf(trees, runOf(deps, tree), async () => {
    const stored = await rootEffectsOf(deps, tree);
    const here = registry?.entriesOf(tree, () => true).map(placeOfEntry) ?? [];
    return { succeeded: new Set([...(stored?.succeeded ?? []), ...here]) };
  });
}

/**
 * The tree ends only with nothing unknown left: `unknown` is what its children on other instances left, and the root's own
 * losses are read now, once every step of this process has returned and what is known is undone.
 */
export async function assertNoneLost(
  deps: AppDeps,
  call: ChildrenSettling,
  unknown: readonly UnknownEffect[],
): Promise<void> {
  const lost = await rootLostEffectsOf(deps, call.tree);
  const trees = deps.compensation?.trees;
  if (lost.length === 0 || trees === undefined) {
    assertNoneUnknown(unknown);
    return;
  }
  await keepUnknownEffects({ trees, tree: call.tree }, call.tree.rootExecutionId, lost);
  assertNoneUnknown(await settledChildrenOf(deps.remoteChildren, call));
}
