import { idempotencyKeyOf } from "../../flow/context/idempotency.js";
import { placeOfEntry } from "../../flow/runtime/compensation/step-place.js";
import {
  areEffectsTold,
  isSame,
  keepUnknownEffects,
  owedAtEnd,
  unknownEffectsOf,
  type KeptEffect,
  type UnknownEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import {
  assertNoneUnknown,
  settledChildrenOf,
  type ChildrenSettling,
} from "../../flow/runtime/remote/children-settling.js";
import type { StepEntry } from "../../flow/runtime/step-entries.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import { isSameVisit } from "../../infrastructure/effect-undo.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "../app-deps.js";
import { runLossKept, runLostEffectsOf, type LostRun } from "../remote/child-losses.js";
import { recordedCallsListed } from "./recorded-calls.js";
import { withCallsTold } from "./calls-told.js";
import type { TreeUndoSites } from "./tree-undo-sites.js";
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
      (await queue?.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId)) ??
      // Stryker disable next-line ArrayDeclaration: "Stryker was here".executionId is undefined, never matching any real execution id
      [];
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
  // Stryker disable next-line ArrayDeclaration: both callers ignore the return value when trees is undefined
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
  unknown: readonly KeptEffect[],
): Promise<void> {
  const lost = await rootLostEffectsOf(deps, call.tree);
  const trees = deps.compensation?.trees;
  if (
    lost.length === 0 ||
    // Stryker disable next-line ConditionalExpression: rootLostEffectsOf already returns [] when trees is undefined
    trees === undefined
  ) {
    assertNoneUnknown(unknown);
    return;
  }
  await keepUnknownEffects({ trees, tree: call.tree }, call.tree.rootExecutionId, lost);
  assertNoneUnknown(await settledChildrenOf(deps.remoteChildren, call));
}

/**
 * `assertNoneLost` of a cancelled tree (#1843): the steps the cancel cut off wrote down their calls of unknown outcome as they
 * returned, so the list is read once they have; a step that has not by then is still inside its call. What the list lacks is
 * added from the calls' own records first. Calls no undo depends on hold nothing.
 */
export async function assertNoneOwed(
  sites: TreeUndoSites,
  call: ChildrenSettling,
  byHand: readonly KeptEffect[],
): Promise<void> {
  const { deps } = sites;
  const { tree } = call;
  const trees = deps.compensation?.trees;
  if (trees === undefined) return;
  const calls = await callsInside(deps, tree, visitsLeftOpen(deps, tree));
  const effects = [...(await rootLostEffectsOf(deps, tree)), ...calls];
  if (effects.length > 0) await keepUnknownEffects({ trees, tree }, tree.rootExecutionId, effects);
  const missing = await recordedCallsListed(sites);
  const settled = await settledChildrenOf(deps.remoteChildren, call);
  const owed = owedAtEnd(settled, true);
  // a single-instance app without remoteChildren still holds on untold needsUndoByHand after a crash
  const untold = await untoldByHand(deps.remoteChildren, { trees, tree });
  const allByHand = [...byHand, ...missing, ...untold];
  // a try after a lift failed again: its effect was told with the hold before, and holds the tree anew
  const again = allByHand.filter((left) => !owed.some((each) => isSame(each, left)));
  assertNoneUnknown([...owed, ...again]);
}

async function untoldByHand(
  remoteChildren: AppDeps["remoteChildren"],
  at: {
    readonly trees: NonNullable<AppDeps["compensation"]>["trees"];
    readonly tree: ExecutionTree;
  },
): Promise<readonly KeptEffect[]> {
  if (
    remoteChildren?.settled !== undefined ||
    // Stryker disable next-line ConditionalExpression: caller already guarantees at.trees is defined
    at.trees === undefined
  )
    return [];
  const { effects, count } = await unknownEffectsOf({ trees: at.trees, tree: at.tree });
  if (count === 0 || (await areEffectsTold({ trees: at.trees, tree: at.tree }, count))) return [];
  return owedAtEnd(
    effects.filter(({ needsUndoByHand }) => needsUndoByHand === true),
    // Stryker disable next-line BooleanLiteral: every filtered effect has needsUndoByHand === true, so owedAtEnd keeps all of them for either flag
    true,
  );
}

/** The undoable visits of the tree still open after `bodiesSettled` waited (no second wait). */
function visitsLeftOpen(deps: AppDeps, tree: ExecutionTree): readonly StepEntry[] {
  const visits = deps.stepEntries?.visits;
  if (visits === undefined) return [];
  return visits.openOf(tree).filter((visit) => visit.isUndoable !== false);
}

/** The calls without an answer of the steps with an undo that are still running. */
async function callsInside(
  { compensation }: AppDeps,
  { tenantId, rootExecutionId }: ExecutionTree,
  open: readonly StepEntry[],
): Promise<readonly KeptEffect[]> {
  const paying = open.filter((visit) => visit.isUndoable !== false);
  if (paying.length === 0) return [];
  const calls =
    (await compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId(
      tenantId,
      rootExecutionId,
    )) ??
    // Stryker disable next-line ArrayDeclaration: equivalent — "Stryker was here" has undefined executionId and status, never matching a string executionId or Pending
    [];
  return calls.flatMap(({ status, name, idempotencyKey: callId, executionId, step }) => {
    const visit = paying.find(
      (each) => each.executionId === executionId && isSameVisit(each, step),
    );
    if (visit === undefined || status !== OutboundCallStatus.Pending) return [];
    return [{ name, callId, executionId, undoOf: idempotencyKeyOf(visit) }];
  });
}
