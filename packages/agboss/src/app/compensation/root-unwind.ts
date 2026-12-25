import { isCancelEnd } from "../cancel-cut.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { UsageRecord } from "../../finops/usage.js";
import { hasUndoableActions, type CompensationEntry } from "../../flow/compensation.js";
import { settledChildrenOf } from "../../flow/runtime/remote/children-settling.js";
import type { ChildIdentityRecord } from "../../flow/runtime/child-records.js";
import { entriesInCheckpoint } from "../../flow/runtime/compensation/checkpoint-entries.js";
import { unwound } from "../../flow/runtime/compensation/unwind.js";
import {
  markUnwinding,
  reasonOfCause,
  unwindingMarkOf,
  UNWINDING_KEY,
  withUndoneMarks,
  type UnwindingMark,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { refreshedEntries } from "./after-undo-look.js";
import { hiddenLaterOr, NOT_HIDDEN } from "../../pii/hidden-on-failure.js";
import { ownValuesHidden, type HideOwn } from "../../pii/known-records.js";
import { recordNamesOf } from "../../pii/sensitive-names.js";
import type { GraphDeps } from "../../graph/deps.js";
import { runConfig } from "../../run/paused.js";
import type { AppDeps } from "../app-deps.js";
import { treeStateOf } from "../pause-frame.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { endOf } from "./undos-before-end.js";
import { leftUndone } from "./left-undone.js";
import { buildUnwindSite, heldStopReasonOf, settleTreeBodies } from "./root-unwind-site.js";
import { type TreeUndoSites, type TreeUnwindCall, type TreeUnwound } from "./tree-undo-sites.js";
import { withoutFinish } from "./finish-reversed.js";
import { recordAtOnce, undoneInFull, type TreeUndone } from "./undone-in-full.js";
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

/** Every entry a tree's checkpoint holds (its root's and its descendants'), with their namespaces and identities. */
interface StoredEntries {
  readonly entries: readonly CompensationEntry[];
  readonly namespaces: ReadonlyMap<string, string>;
  readonly children: ReadonlyMap<string, ChildIdentityRecord>;
}

/** The entries of the tree's checkpoint; none without a saver. */
export async function checkpointOf(deps: AppDeps, state: TreeState): Promise<StoredEntries> {
  const namespaces = new Map<string, string>();
  const children = new Map<string, ChildIdentityRecord>();
  const saver = deps.pause?.checkpointer;
  if (saver === undefined) return { entries: [], namespaces, children };
  const found = await entriesInCheckpoint(
    saver,
    runConfig(state.runId, state.tenantId),
    state.runId,
  );
  for (const { executionId, namespace, child } of found) {
    namespaces.set(executionId, namespace);
    if (child !== undefined) children.set(executionId, child);
  }
  return { entries: found.flatMap((each) => each.entries), namespaces, children };
}

/** Whether a workflow of the tree (its own, or a child's at any depth) declares an undo. */
function treeHasUndoableActions(deps: GraphDeps<string>, seen = new Set<string>()): boolean {
  if (seen.has(deps.config.name)) return false;
  seen.add(deps.config.name);
  if (hasUndoableActions(deps.graph)) return true;
  return [...deps.graph.nodes.values()].some((node) => {
    const child =
      node.kind === ComponentKind.Workflow ? deps.childDepsOf?.(node.component) : undefined;
    return child !== undefined && treeHasUndoableActions(child, seen);
  });
}

/** The tree's marks (none kept when the application has no tree keys). */
export const marksOf = (deps: AppDeps, state: TreeState): UnwindMarks => ({
  trees: deps.compensation?.trees,
  tree: treeOf(state),
  key: UNWINDING_KEY,
});

/** Whether the tree can have anything to undo (a workflow of it declares an undo). */
export const canUnwind = (deps: AppDeps): boolean => treeHasUndoableActions(deps);

/** The mark of the root's own end: the values its checkpoint holds hidden in it; its whole text, when that cannot be read. */
async function rootMarkOf(deps: AppDeps, state: TreeState, cause: unknown): Promise<UnwindingMark> {
  if (recordNamesOf(deps).actions.size === 0) return unwindingMarkOf(cause);
  const tree = { tenantId: state.tenantId, rootExecutionId: state.runId };
  const hide = await hiddenLaterOr<HideOwn>(
    async () => {
      const { startInput, contexts, scope, outdatedValues, ...made } = await treeStateOf(
        deps,
        tree,
      );
      const calls = [made.actionCalls, made.a2aCalls, made.toolCalls];
      return ownValuesHidden(deps, [startInput, contexts, scope, outdatedValues, calls]);
    },
    () => () => NOT_HIDDEN,
  );
  return unwindingMarkOf(cause, hide);
}

/** Marks the tree's undo under way (before it starts, or before its record leaves `paused`). */
export async function markTreeUnwinding(
  deps: AppDeps,
  state: TreeState,
  cause: unknown,
): Promise<void> {
  if (canUnwind(deps))
    await markUnwinding(marksOf(deps, state), await rootMarkOf(deps, state, cause));
}

/**
 * Marks the end a fenced holder defers (#1694): written whatever the workflows declare — the one
 * durable trace of a failure its holder could not record, which the end at rest, the recovery sweep
 * or the next take of the lease finishes, so the failed step is never run again.
 */
export async function markDeferredEnd(
  deps: AppDeps,
  state: TreeState,
  cause: unknown,
): Promise<void> {
  await markUnwinding(marksOf(deps, state), await rootMarkOf(deps, state, cause));
}

/** An undo of the pass that ends its own tree: no takeover. */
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
): Promise<TreeUnwound<TCause>> {
  const tree = treeOf(state);
  const isCancelled = isCancelEnd(call.cause);
  // first of all nobody else may add to what is undone below (#1850): the checkpoint is read after the wait
  const unknown = await settledChildrenOf(deps.remoteChildren, {
    ...call,
    tree,
    isEvery: true,
    isCancelled,
  });
  await settleTreeBodies(deps, tree, { lost: call.signal, cleanupBound: call.cleanupBound });
  const ctx = await unwindContextOf(deps, state, call, marks);
  const { checkpoint, namespaces, children, known, mirrored, awaited, reason, sites } = ctx;
  const record = (usage: readonly UsageRecord[]): Promise<void> =>
    recordAtOnce(deps, checkpoint, usage);
  await counted(known);
  const afterLoop = () =>
    refreshedEntries(deps, state, marks, () => checkpointOf(deps, state), namespaces, children);
  const undo = async (entries: readonly CompensationEntry[]): Promise<TreeUndone> => {
    const base = { tree, lost: call.signal, cleanupBound: call.cleanupBound, skipBodiesWait: true };
    const undone = await unwound(
      buildUnwindSite(deps, { ...base, marks, known: entries, sites, reason, record, afterLoop }),
    );
    await record(undone.usage);
    return undone;
  };
  const done = await undoneInFull(sites, { ...call, tree }, { known, mirrored, unknown }, undo);
  // read only now: a child's own undo may have ended while this one ran
  const ended = deps.compensation?.registry.entriesOf(tree, () => true) ?? [];
  return endOf(state.runId, call.cause, { known, mirrored: ended, awaited }, done);
}

/** Undoes the tree's open entries; what its end raises. */
export async function unwoundTree<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<TCause>,
): Promise<TreeUnwound<TCause>> {
  const { counted } = takeoverOf(call);
  const tree = treeOf(state);
  if (!canUnwind(deps)) {
    await counted([]);
    return { error: call.cause, compensations: [] };
  }
  const initialStop = await heldStopReasonOf(deps, tree);
  if (initialStop !== undefined) {
    await counted([]);
    return { error: call.cause, compensations: await leftUndone(deps, state, initialStop) };
  }
  const marks = marksOf(deps, state);
  await markTreeUnwinding(deps, state, call.cause);
  return finishUnwind(deps, state, call, marks, counted);
}
