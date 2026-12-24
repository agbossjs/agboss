import { ComponentKind } from "../../flow/runtime/records.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { errorRecordOf } from "../../core/error-record.js";
import type { FrameLease } from "../../flow/context/frame.js";
import { meterOf } from "../../budgets/execution-budgets.js";
import type { UsageRecord } from "../../finops/usage.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  compensationRecordsOf,
  hasUndoableActions,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { entriesInCheckpoint } from "../../flow/runtime/compensation/checkpoint-entries.js";
import { mergedEntries, unwound } from "../../flow/runtime/compensation/unwind.js";
import {
  markUndone,
  markUnwinding,
  reasonOfCause,
  unwindingMarkOf,
  unwindingOf,
  UNWINDING_KEY,
  withUndoneMarks,
  type UnwindingMark,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { COMPENSATION_TIMEOUT } from "../../flow/compensation.js";
import { systemClock } from "../../infrastructure/clock.js";
import { hiddenLaterOr, NOT_HIDDEN } from "../../pii/hidden-on-failure.js";
import { ownValuesHidden, type HideOwn } from "../../pii/known-records.js";
import { recordNamesOf } from "../../pii/sensitive-names.js";
import type { GraphDeps } from "../../graph/deps.js";
import { runConfig } from "../../run/paused.js";
import type { AppDeps } from "../app-deps.js";
import { treeStateOf, type TreeState as CheckpointState } from "../pause-frame.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { undoSiteOf, type TreeUndoSites } from "./tree-undo-sites.js";

/**
 * The automatic undo of a tree that ends without a finish (#340 PR 3, Q2 / Q6): its pass rejected
 * (an uncaught failure or limit, a cancel — local, or another instance's request), or a paused tree
 * is cancelled. Run by the lease's holder before the tree's keys are removed and `onExecutionError`
 * is observed: first the tree's running step bodies are awaited (children still undoing in this
 * process among them, Q-A, up to `compensationTimeout`), then every open entry of the tree — the
 * root's, and a descendant's no child node undid here (a paused child) — is undone newest first,
 * from its checkpoint (pending writes applied, Q-C) merged with the instance registry (S2); the
 * tree is sealed for a body that returns later (Q-B). The undo's spend is written to the ledger at
 * once. A failing undo makes the tree's error `ExecutionError.CompensationFailed` (its cause the original).
 * Durable (#340 PR 4): `@agboss/unwinding` is written before the undo starts and
 * `@agboss/compensated/<key>` after each success — an instance that takes the tree over finishes the
 * rest, the undos marked done skipped (`withUndoneMarks`).
 */

/** Why the tree ends, and the lease's signal its undo runs under. */
export interface TreeUnwindCall<TCause> {
  readonly cause: TCause;
  readonly signal: AbortSignal;
  /** The lease the undo runs under: its actions fence with it (#471). */
  readonly lease: FrameLease;
}

/** What the tree's end raises and the undo records its error event carries. */
export interface TreeUnwound<TCause> {
  /** The cause, or `ExecutionError.CompensationFailed` (caused by it) when an undo failed. */
  readonly error: TCause | ExecutionError.CompensationFailed;
  readonly compensations: readonly CompensationRecord[];
}

/** Every entry the tree's checkpoint holds (its root's and its descendants'), with their namespaces. */
async function checkpointOf(deps: AppDeps, state: TreeState) {
  const namespaces = new Map<string, string>();
  const saver = deps.pause?.checkpointer;
  if (saver === undefined) return { entries: [], namespaces };
  const found = await entriesInCheckpoint(
    saver,
    runConfig(state.runId, state.tenantId),
    state.runId,
  );
  for (const each of found) namespaces.set(each.executionId, each.namespace);
  return { entries: found.flatMap((each) => each.entries), namespaces };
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

/** Writes the undo's spend to the execution's budgets' counters at once. */
async function recordAtOnce(
  deps: AppDeps,
  checkpoint: CheckpointState,
  usage: readonly UsageRecord[],
): Promise<void> {
  if (deps.budgets === undefined) return;
  await meterOf(deps.budgets, checkpoint.budgets ?? [], 0).record(usage);
}

/** The records of the root's error event: its undos before the end, then the end's, as they ran. */
function recordsOf(
  state: TreeState,
  known: readonly CompensationEntry[],
  closed: readonly CompensationEntry[],
): readonly CompensationRecord[] {
  const keys = new Set(closed.map((entry) => entry.key));
  const before = known.filter((entry) => entry.executionId === state.runId && !keys.has(entry.key));
  return compensationRecordsOf([...before, ...closed]);
}

/** The tree's marks (none kept when the application has no tree keys). */
const marksOf = (deps: AppDeps, state: TreeState): UnwindMarks => ({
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

/** The record of an undo a stop cut off: its step may still hold its side effect, as after an undo that threw. */
const cutOffRecordOf = (
  entry: CompensationEntry,
  reason: CompensationReason,
  at: string,
): CompensationRecord => ({
  compensated: entry.compensated,
  compensator: {
    name: entry.compensator,
    kind: ComponentKind.Action,
    promptHash: undefined,
    schemaHash: undefined,
  },
  reason,
  status: CompensationStatus.Failed,
  error: errorRecordOf(
    new ExecutionError.HoldUndoBlocked({
      message: `${entry.action} is not undone: the execution was stopped while its undo was held`,
    }),
  ),
  startedAt: at,
  endedAt: at,
});

/**
 * What a stop leaves of an undo under way (#1763), newest first: the undos done, and each step still open as a failed one
 * with `execution.hold-undo-blocked`. Entries that cannot be read are told and left out: they never keep a stop from ending
 * the tree.
 */
export async function leftUndone(
  deps: AppDeps,
  state: TreeState,
): Promise<readonly CompensationRecord[]> {
  try {
    const marks = marksOf(deps, state);
    const { entries } = await checkpointOf(deps, state);
    const known = await withUndoneMarks(marks, entries);
    const mark = marks.trees && (await unwindingOf(marks.trees, marks.tree, UNWINDING_KEY));
    const reason = mark?.reason ?? CompensationReason.ExecutionFailed;
    const at = (deps.clock ?? systemClock).now().toISOString();
    const mirrored = deps.compensation?.registry.entriesOf(marks.tree, () => true) ?? [];
    return [...mergedEntries(known, mirrored)]
      .sort((first, second) => second.sequence - first.sequence)
      .flatMap((entry) =>
        entry.status === CompensationEntryStatus.Open
          ? cutOffRecordOf(entry, reason, at)
          : (entry.undo ?? []),
      );
  } catch (error) {
    deps.log.warn(
      "execution.record-incomplete",
      `execution ${state.runId} is stopped, and what its undo left cannot be named: ${errorRecordOf(error).code}`,
      { executionId: state.runId, tenantId: state.tenantId },
    );
    return [];
  }
}

/** Undoes the tree's open entries; what its end raises. */
export async function unwoundTree<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<TCause>,
): Promise<TreeUnwound<TCause>> {
  if (!canUnwind(deps)) return { error: call.cause, compensations: [] };
  const tree = treeOf(state);
  const marks = marksOf(deps, state);
  await markTreeUnwinding(deps, state, call.cause);
  const checkpoint = await treeStateOf(deps, {
    tenantId: state.tenantId,
    rootExecutionId: state.runId,
  });
  const stored = await checkpointOf(deps, state);
  const known = await withUndoneMarks(marks, stored.entries);
  // Stryker disable next-line ArrayDeclaration: the records list the root's own entries only, and a stray string names no execution
  const mirrored = deps.compensation?.registry.entriesOf(tree, () => true) ?? [];
  const owner = await deps.turns.threadOwner(deps.config.name, state.tenantId, state.threadId);
  const sites: TreeUndoSites = {
    ...{ deps, state, checkpoint, ownerId: owner?.owner, signal: call.signal, lease: call.lease },
    reason: reasonOfCause(call.cause),
    namespaces: stored.namespaces,
  };
  const record = (usage: readonly UsageRecord[]): Promise<void> =>
    recordAtOnce(deps, checkpoint, usage);
  const done = await unwound({
    tree,
    covers: () => true,
    runs: () => true,
    known,
    undoSiteOf: (entry) => undoSiteOf(sites, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock: deps.clock ?? systemClock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    isSealing: true,
    record,
    onUndone: (entry) => markUndone(marks, entry),
  });
  await record(done.usage);
  const compensations = recordsOf(state, mergedEntries(known, mirrored), done.closed);
  const error =
    done.failures.length === 0
      ? call.cause
      : new ExecutionError.CompensationFailed({ failures: done.failures, cause: call.cause });
  return { error, compensations };
}
