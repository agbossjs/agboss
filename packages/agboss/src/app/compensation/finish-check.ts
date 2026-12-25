import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
  type CompensationEntry,
} from "../../flow/compensation.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import type { FrameLease } from "../../flow/context/frame.js";
import { canLeaveEntries } from "../../flow/runtime/compensation/held-entries.js";
import { undoOf, UndoKind } from "../../flow/runtime/compensation/undo-names.js";
import { mergedEntries, unwound, type Unwound } from "../../flow/runtime/compensation/unwind.js";
import { markUndone, withUndoneMarks } from "../../flow/runtime/compensation/unwinding-marks.js";
import { settledChildrenOf } from "../../flow/runtime/remote/children-settling.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import { treeStateOf } from "../pause-frame.js";
import { pausedErrorOf } from "../paused-tree.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { assertNoneLost } from "./root-losses.js";
import { canUnwind, checkpointOf, marksOf } from "./root-unwind.js";
import { undoLedgerOf } from "./undone-in-full.js";
import { treeErrorOf } from "./tree-failures.js";
import { undoSiteOf } from "./tree-undo-sites.js";

/**
 * The last look before a tree finishes (#1850): its root reached a finish, and its record is not written yet. Every effect a
 * child workflow of it left, at any depth, in this process or on another instance, must be undone by now or be the root's own,
 * which its finish keeps. It is read from what the stores hold of the whole tree, not from what ran in this pass: a step may
 * have failed, been given up or been lost with its instance, and nobody entered its children again. What is still open is
 * undone here; what nobody can tell the outcome of holds the tree. No worker adds to it afterwards: a live one was waited
 * for, and the lease of a lost one is taken for good, so its late write is refused. A step of this process that returned
 * after its pass aborted was awaited and its write stored before the pass decided its way out (#1852).
 */

/** The holder that finishes the tree. */
export interface FinishCall {
  /** What the root holds at its finish: committed by it, or closed before. */
  readonly kept: readonly CompensationEntry[];
  readonly signal: AbortSignal;
  readonly lease: FrameLease;
  /** Whether an operator froze the tree meanwhile: an undo under this lease would be refused. */
  readonly isFenced?: (() => Promise<boolean>) | undefined;
  /** The stop or cancel accepted meanwhile (`CompensationParts.interrupted`). */
  readonly interrupted?: (() => Promise<Error | undefined>) | undefined;
}

/** Whether a child workflow of the root can hold an effect that is to be undone: any other tree is not looked at. */
const canChildrenLeave = (deps: AppDeps): boolean =>
  [...deps.graph.nodes.values()].some(
    ({ id, kind }) => kind === ComponentKind.Workflow && canLeaveEntries(deps, id),
  );

/** The effects of the tree's children: still open or closed, without the ones the root holds itself. */
async function childrensIn(
  deps: AppDeps,
  state: TreeState,
  { stored, kept }: { readonly stored: readonly CompensationEntry[] } & Pick<FinishCall, "kept">,
): Promise<readonly CompensationEntry[]> {
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const ofRoot = new Set(kept.map((entry) => entry.key));
  const entries = mergedEntries(stored, mirrored).filter((entry) => !ofRoot.has(entry.key));
  return withUndoneMarks(marksOf(deps, state), entries);
}

async function undoIfLeft(
  deps: AppDeps,
  state: TreeState,
  call: FinishCall,
  found: Awaited<ReturnType<typeof checkpointOf>> & {
    readonly left: readonly CompensationEntry[];
    readonly all: readonly CompensationEntry[];
  },
): Promise<Pick<Unwound, "failures" | "finish">> {
  // a stop or a cancel accepted while the children were waited for ends the tree in its place: a stop undoes nothing
  const interrupted = await call.interrupted?.();
  if (interrupted !== undefined) throw interrupted;
  if ((await call.isFenced?.()) === true) throw pausedErrorOf(state.threadId);
  return undoLeft(deps, state, call, found);
}

/** Undoes what the tree's children left; rejects when an undo failed, or when the tree must be held. */
export async function assertNothingLeft(
  deps: AppDeps,
  state: TreeState,
  call: FinishCall,
): Promise<void> {
  const tree = treeOf(state);
  const { signal, lease } = call;
  if (!canChildrenLeave(deps)) {
    if (canUnwind(deps)) await assertNoneLost(deps, { tree, signal, lease }, []);
    return;
  }
  const unknown = await settledChildrenOf(deps.remoteChildren, { tree, signal, lease });
  const stored = await checkpointOf(deps, state);
  const entries = await childrensIn(deps, state, { stored: stored.entries, kept: call.kept });
  const left = entries.filter((entry) => entry.status === CompensationEntryStatus.Open);
  const undo =
    left.length === 0
      ? undefined
      : await undoIfLeft(deps, state, call, { ...stored, left, all: entries });
  await assertNoneLost(deps, { tree, signal, lease }, unknown);
  await undo?.finish();
  // an undo that failed before, of a child given up: nobody read its error
  const cause = leftOf(state);
  const failure = treeErrorOf(cause, entries, undo?.failures ?? []);
  if (failure !== cause) throw failure;
}

/** Why what a child left is undone. */
const leftOf = (state: TreeState): ExecutionCancelledError =>
  new ExecutionCancelledError({
    message: `a child of execution ${state.runId} ended without a finish and left what it had done`,
  });

async function undoLeft(
  deps: AppDeps,
  state: TreeState,
  { signal, lease, kept }: FinishCall,
  found: Awaited<ReturnType<typeof checkpointOf>> & {
    readonly left: readonly CompensationEntry[];
    readonly all: readonly CompensationEntry[];
  },
): Promise<Pick<Unwound, "failures" | "finish">> {
  const tree = treeOf(state);
  const checkpoint = await treeStateOf(deps, tree);
  const owner = await deps.turns.threadOwner(deps.config.name, state.tenantId, state.threadId);
  const sites = {
    ...{ deps, state, checkpoint, ownerId: owner?.owner, signal, lease },
    ...{ namespaces: found.namespaces, children: found.children },
    // the child that left it was given up or failed; its tree goes on
    reason: CompensationReason.ExecutionCancelled,
  };
  const keys = new Set(found.left.map((entry) => entry.key));
  const executions = new Set(found.left.map((entry) => entry.executionId));
  const cause = leftOf(state);
  const ledger = undoLedgerOf(deps, checkpoint);
  const { usage, failures, finish } = await unwound({
    tree,
    beginning: {
      undo: undoOf(UndoKind.Left, state.runId, ...[...keys].sort()),
      lease,
      cause,
      reason: sites.reason,
    },
    covers: (entry) => keys.has(entry.key),
    runs: (entry) => executions.has(entry.executionId),
    known: found.left,
    // a step the root keeps may have got the effect a child left, and a step committed or undone in that child may have made it (#1621)
    others: [...found.all, ...kept],
    goesOn: state.runId,
    undoSiteOf: (entry) => undoSiteOf(sites, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock: deps.clock ?? systemClock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    isSealing: false,
    ...ledger,
    onUndone: (entry) => markUndone(marksOf(deps, state), entry),
  });
  await ledger.record(usage);
  return { failures, finish };
}
