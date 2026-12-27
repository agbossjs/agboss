import { isCancelEnd } from "../cancel-cut.js";
import type { CompensationEntry } from "../../flow/compensation.js";
import type { KeptEffect } from "../../flow/runtime/compensation/unknown-effects.js";
import { undoOf, UndoKind } from "../../flow/runtime/compensation/undo-names.js";
import {
  reasonOfCause,
  withUndoneMarks,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { refreshedEntries } from "./after-undo-look.js";
import type { UndoRequest } from "../../infrastructure/execution-undo.js";
import type { AppDeps } from "../app-deps.js";
import { treeStateOf } from "../pause-frame.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { endOf } from "./undos-before-end.js";
import { heldStopReasonOf, runRootUnwind, settleTreeBodies } from "./root-unwind-site.js";
import { type TreeUndoSites, type TreeUnwindCall, type TreeUnwound } from "./tree-undo-sites.js";
import { withoutFinish } from "./finish-reversed.js";
import { heldStoppedResultOf } from "./left-undone.js";
import {
  canUnwind,
  checkpointOf,
  markDeferredEnd,
  marksOf,
  markTreeUnwinding,
  treeSitesOf,
  undoLedgerOf,
  type StoredEntries,
} from "./tree-unwind-state.js";
import {
  settleBeforeUnwind,
  undoneInFull,
  withoutAlreadyFailed,
  withPriorFailures,
  type TreeUndone,
} from "./undone-in-full.js";
import type { UndoTakeover } from "../undo-takeover.js";

/**
 * The automatic undo of a tree that ends without a finish (#340 PR 3, Q2 / Q6): its pass rejected
 * (an uncaught failure or limit, a cancel — local, or another instance's request), or a paused tree
 * is cancelled. Run by the lease's holder before the tree's keys are removed and `onExecutionError`
 * is observed: first the tree's running step bodies are awaited (children still undoing in this
 * process among them, Q-A, up to `compensationTimeout`), then every open entry of the tree — the
 * root's, and a descendant's no child node undid here (a paused child) — is undone newest first,
 * from its checkpoint (pending writes applied, Q-C) merged with the instance registry (S2); the
 * tree is sealed for a body that returns later (Q-B). The undo's spend is written to the ledger at
 * once. A failing undo, one before the end or a child's own among them (`treeErrorOf`), makes the tree's error
 * `ExecutionError.CompensationFailed` (its cause the original).
 * Durable (#340 PR 4): `@agboss/unwinding` is written before the undo starts and
 * `@agboss/compensated/<key>` after each success — an instance that takes the tree over finishes the
 * rest, the undos marked done skipped (`withUndoneMarks`).
 */

export {
  canUnwind,
  checkpointOf,
  markDeferredEnd,
  marksOf,
  markTreeUnwinding,
  treeSitesOf,
  type StoredEntries,
};

/** The undo of the whole tree, as its fence row names it. */
const treeUndoOf = (state: TreeState): UndoRequest => undoOf(UndoKind.Tree, state.runId);

/** An undo of the pass that ends its own tree: no takeover. */
// Stryker disable next-line ArrowFunction: await undefined resolves identically to await Promise.resolve()
const NOT_COUNTED: UndoTakeover = { counted: () => Promise.resolve() };
const takeoverOf = ({ takeover = NOT_COUNTED }: TreeUnwindCall<unknown>): UndoTakeover => takeover;

async function unwindContextOf<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<TCause>,
  marks: UnwindMarks,
) {
  const tree = treeOf(state);
  const checkpoint = await treeStateOf(deps, tree);
  const stored = await checkpointOf(deps, state);
  // a failed step's or a join's undo that runs now marks what it undid: awaited before the marks are read
  const awaited = (await deps.compensation?.registry.undosSettled(tree)) ?? new Set<string>();
  call.signal.throwIfAborted();
  const namespaces = new Map(stored.namespaces);
  const children = new Map(stored.children);
  const known = await withUndoneMarks(marks, await withoutFinish(deps, tree, stored.entries));
  // Stryker disable next-line ArrayDeclaration: the records list the root's own entries only, and a stray string names no execution
  const mirrored = deps.compensation?.registry.entriesOf(tree, () => true) ?? [];
  const owner = await deps.turns.threadOwner(deps.config.name, state.tenantId, state.threadId);
  const reason = reasonOfCause(call.cause);
  const sites: TreeUndoSites = {
    ...{ deps, state, checkpoint, ownerId: owner?.owner, signal: call.signal, lease: call.lease },
    reason,
    namespaces,
    children,
  };
  return { tree, checkpoint, namespaces, children, known, mirrored, awaited, reason, sites };
}

async function finishUnwind<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<TCause>,
  marks: UnwindMarks,
  counted: UndoTakeover["counted"],
  unknown: readonly KeptEffect[],
): Promise<TreeUnwound<TCause>> {
  const tree = treeOf(state);
  const isCancelled = isCancelEnd(call.cause);
  await settleTreeBodies(deps, tree, { lost: call.signal, cleanupBound: call.cleanupBound });
  const ctx = await unwindContextOf(deps, state, call, marks);
  const { known, mirrored, awaited, sites, checkpoint, namespaces, children, reason } = ctx;
  const ledger = undoLedgerOf(deps, checkpoint);
  await counted(known);
  const afterLoop = () =>
    refreshedEntries(deps, state, marks, () => checkpointOf(deps, state), namespaces, children);
  const beginning = { undo: treeUndoOf(state), lease: call.lease, cause: call.cause, reason };
  const base = { tree, lost: call.signal, cleanupBound: call.cleanupBound, skipBodiesWait: true };
  const undo = (entries: readonly CompensationEntry[]): Promise<TreeUndone> =>
    runRootUnwind(deps, {
      ...base,
      beginning,
      marks,
      known: entries,
      sites,
      reason,
      ...ledger,
      afterLoop,
    });
  const knownToUndo = withoutAlreadyFailed(known, call.alreadyFailed?.keys);
  const settleCall = { ...call, tree, isEvery: false, isCancelled };
  const done = await undoneInFull(
    sites,
    settleCall,
    { known: knownToUndo, mirrored, unknown },
    undo,
  );
  if ((done.skipped?.length ?? 0) === 0) await done.finish();
  // read only now: a child's own undo may have ended while this one ran
  // Stryker disable next-line ArrayDeclaration: endOf drops a bare string because holderOf is undefined and undo is undefined
  const ended = deps.compensation?.registry.entriesOf(tree, () => true) ?? [];
  const result = endOf(state.runId, call.cause, { known, mirrored: ended, awaited }, done);
  return withPriorFailures(result, call.alreadyFailed?.records);
}

/** Undoes the tree's open entries; what its end raises. */
export async function unwoundTree<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<TCause>,
): Promise<TreeUnwound<TCause>> {
  const { counted } = takeoverOf(call);
  const tree = treeOf(state);
  const { unknown, extra } = await settleBeforeUnwind(deps, state, tree, call);
  if (!canUnwind(deps)) {
    await counted([]);
    return { error: call.cause, compensations: [], ...extra };
  }
  const initialStop = await heldStopReasonOf(deps, tree, call.lease);
  if (initialStop !== undefined) {
    await counted([]);
    return { ...(await heldStoppedResultOf(deps, state, call.cause, call.lease)), ...extra };
  }
  const marks = marksOf(deps, state);
  await markTreeUnwinding(deps, state, call.cause);
  return { ...(await finishUnwind(deps, state, call, marks, counted, unknown)), ...extra };
}
