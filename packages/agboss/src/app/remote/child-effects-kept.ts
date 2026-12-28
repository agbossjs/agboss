import type { CompensationEntry } from "../../flow/compensation.js";
import { canHoldEntries } from "../../flow/runtime/compensation/held-entries.js";
import { keepUnknownEffects } from "../../flow/runtime/compensation/unknown-effects.js";
import {
  childUnwindingKeyOf,
  UNWINDING_KEY,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { takeUnkeptUndoable, type StepEntry } from "../../flow/runtime/step-entries.js";
import type { AppDeps } from "../app-deps.js";
import { entriesNotKept, keptEntries, tellNotKept } from "../compensation/kept-entries.js";
import type { HeldExecutionLease } from "../execution-leases.js";
import { interruptOf } from "../interrupt-requests.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import type { ClaimedChild } from "./child-end-event.js";
import type { ChildRegistry } from "./child-registry.js";
import type { decodedRun } from "../../flow/runtime/remote/remote-child-run.js";

/**
 * What a worker leaves of a child whose pass threw, before its row says that it ended (#1850). The instance that ends the
 * tree, or the child's parent, undoes the child's steps from its checkpoint, and waits for this worker as long as its lease
 * lives. An aborted pass rejects before its steps return: one that ignores the signal may still pay. So the worker waits for
 * them and keeps what they did, and only then completes the row.
 */

/** A child whose pass threw, on the worker that holds its lease. */
export interface StoppedChild {
  readonly parts: {
    readonly registry: ChildRegistry;
    readonly serde: Parameters<typeof decodedRun>[0];
  };
  readonly claimed: ClaimedChild;
  /** The deps of the tree's root, on this instance. */
  readonly rootDeps: AppDeps;
  readonly lease: HeldExecutionLease;
  /** The pass's signal: its tree ended or paused, its lease lost, its instance stopped past its timeout. */
  readonly signal: AbortSignal;
  /** The instance's stop past its timeout: nothing more is waited for. */
  readonly interruption: AbortSignal;
}

const stateOf = ({ claimed, rootDeps }: StoppedChild): TreeState => ({
  tenantId: claimed.row.tenantId,
  threadId: claimed.run.threadId,
  runId: claimed.row.rootExecutionId,
  startedVersion: rootDeps.config.version,
});

/** Resolves once the child's own steps returned and what they leave to undo is written, or `until` aborts; the ones still open then. */
async function stepsReturned(
  child: StoppedChild,
  until: AbortSignal,
): Promise<readonly StepEntry[]> {
  const { scopeKey } = child.lease;
  const open = await child.rootDeps.stepEntries?.visits.closedWhere(
    treeOf(stateOf(child)),
    (entry) => entry.scopeKey === scopeKey,
    until,
  );
  return open ?? [];
}

/** Whether the tree, or the child in it, ends: no worker runs its steps again. */
async function isEnding({ claimed, rootDeps }: StoppedChild): Promise<boolean> {
  const { tenantId, executionId, rootExecutionId } = claimed.row;
  // Stryker disable next-line OptionalChaining: equivalent — isEnding is only called inside toldOfLate's catch block, so throwing yields no log just like returning false
  const trees = rootDeps.compensation?.trees;
  const tree = { tenantId, rootExecutionId };
  if (trees === undefined) return false;
  if ((await interruptOf(trees, tree)) !== undefined) return true;
  for (const key of [UNWINDING_KEY, childUnwindingKeyOf(executionId)])
    if ((await trees.findByIdInTree(tree, key)) !== undefined) return true;
  // Stryker disable next-line OptionalChaining: equivalent — isEnding is only called inside toldOfLate's catch block, so throwing yields no log just like returning false
  const queue = rootDeps.remoteChildren?.queue;
  return (
    queue !== undefined &&
    (await queue.findByTenantIdAndExecutionId(tenantId, executionId)) === undefined
  );
}

/**
 * The lease is lost: this worker writes nothing any more. Another one runs the steps of a tree that goes on again; of a tree
 * that ends, the undoable steps that still ran here are told once they returned, whatever they did: a step that ends without
 * its lease records no outcome, and leaves no entry even when its action succeeded.
 */
async function toldOfLate(
  child: StoppedChild,
  open: readonly StepEntry[],
  unkept: readonly string[],
  leave: (() => void) | undefined,
): Promise<void> {
  const state = stateOf(child);
  try {
    await stepsReturned(child, new AbortController().signal);
    const late = open.filter((entry) => entry.isUndoable === true).map((entry) => entry.nodeId);
    const done = (await notKeptOf(child, state)).map((entry) => entry.action);
    const actions = [...new Set([...late, ...unkept, ...done])].map((action) => ({ action }));
    if (actions.length > 0 && (await isEnding(child)))
      tellNotKept(
        child.rootDeps,
        state,
        actions,
        "its instance lost the lease while it ran: outcome not recorded",
      );
  } catch {
    // a store that does not answer: the instance that took the lease has named the action already
  } finally {
    leave?.();
  }
}

/** The child's own entries the checkpoint does not have; another child of the tree here has a worker of its own. */
async function notKeptOf(
  child: StoppedChild,
  state: TreeState,
): Promise<readonly CompensationEntry[]> {
  const { executionId } = child.claimed.row;
  const entries = await entriesNotKept(child.rootDeps, state);
  const others =
    (await child.rootDeps.remoteChildren?.queue.findAllByTenantIdAndRootExecutionId(
      state.tenantId,
      state.runId,
    )) ??
    // Stryker disable next-line ArrayDeclaration: "Stryker was here".executionId is undefined, never matching any real entry
    [];
  const queued = new Set(others.map((row) => row.executionId).filter((id) => id !== executionId));
  return entries.filter((entry) => !queued.has(entry.executionId));
}

/** Waits for the stopped child's steps and keeps what they did; the caller completes the row only if it still may. */
export async function childEffectsKept(child: StoppedChild): Promise<void> {
  const { claimed, rootDeps, lease, interruption } = child;
  if (!canHoldEntries(claimed.deps)) return;
  const open = await stepsReturned(child, AbortSignal.any([lease.signal, interruption]));
  const unkept = takeUnkeptUndoable(lease);
  // it writes nothing any more: whoever took the lease of an ending tree found the step under way, and names it;
  // enterChild synchronously BEFORE returning so #1934 cleanup in child-completion cannot drop entries mid-handoff.
  if (lease.signal.aborted || unkept.length > 0) {
    const leaveLate = rootDeps.compensation?.registry.enterChild(
      treeOf(stateOf(child)),
      lease.scopeKey,
    );
    void toldOfLate(child, open, unkept, leaveLate);
    return;
  }
  const state = stateOf(child);
  const homeless = await keptEntries(rootDeps, state, lease);
  const trees = rootDeps.compensation?.trees;
  if (homeless.length > 0 && trees !== undefined)
    await keepUnknownEffects(
      { trees, tree: treeOf(state) },
      claimed.row.executionId,
      homeless.map(({ action, executionId }) => ({ name: action, executionId })),
    );
  // a step still runs as the instance goes: the lease is not given back, so that whoever takes it knows its holder was lost
  if (open.length > 0) lease.leaveToExpire(interruption.reason);
}
