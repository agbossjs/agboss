import type { PriceHolds } from "../../flow/runtime/budget-services.js";
import { meterOf } from "../../budgets/execution-budgets.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { errorRecordOf } from "../../core/error-record.js";
import type { UsageRecord } from "../../finops/usage.js";
import {
  CompensationStatus,
  hasUndoableActions,
  type CompensationEntry,
  type CompensationReason,
  type CompensationRecord,
} from "../../flow/compensation.js";
import type { ChildIdentityRecord } from "../../flow/runtime/child-records.js";
import { entriesInCheckpoint } from "../../flow/runtime/compensation/checkpoint-entries.js";
import { undoOf, UndoKind } from "../../flow/runtime/compensation/undo-names.js";
import {
  markUnwinding,
  unwindingMarkOf,
  UNWINDING_KEY,
  type UnwindingMark,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { GraphDeps } from "../../graph/deps.js";
import { hiddenLaterOr, NOT_HIDDEN } from "../../pii/hidden-on-failure.js";
import { ownValuesHidden, type HideOwn } from "../../pii/known-records.js";
import { recordNamesOf } from "../../pii/sensitive-names.js";
import { runConfig } from "../../run/paused.js";
import type { AppDeps } from "../app-deps.js";
import { treeStateOf, type TreeState as CheckpointState } from "../pause-frame.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import type { TreeUndoSites, TreeUnwindCall } from "./tree-undo-sites.js";

/**
 * Shared leaf helpers for a tree's automatic undo (`root-unwind.ts`, `root-unwind-site.ts`,
 * `begun-parts.ts`, `left-undone.ts`, `undone-in-full.ts`): kept here so those modules form an
 * acyclic import graph without ESM circular-initialization deadlocks.
 */

/** Every entry a tree's checkpoint holds (its root's and its descendants'), with their namespaces and identities. */
export interface StoredEntries {
  readonly entries: readonly CompensationEntry[];
  readonly namespaces: ReadonlyMap<string, string>;
  readonly children: ReadonlyMap<string, ChildIdentityRecord>;
}

/** Whether a workflow of the tree (its own, or a child's at any depth) declares an undo. */
export function treeHasUndoableActions(deps: GraphDeps<string>, seen = new Set<string>()): boolean {
  if (seen.has(deps.config.name)) return false;
  seen.add(deps.config.name);
  if (hasUndoableActions(deps.graph)) return true;
  return [...deps.graph.nodes.values()].some((node) => {
    const child =
      node.kind === ComponentKind.Workflow ? deps.childDepsOf?.(node.component) : undefined;
    return child !== undefined && treeHasUndoableActions(child, seen);
  });
}

/** Whether the tree can have anything to undo (a workflow of it declares an undo). */
export const canUnwind = (deps: AppDeps): boolean => treeHasUndoableActions(deps);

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

/** The tree's marks (none kept when the application has no tree keys). */
export const marksOf = (deps: AppDeps, state: TreeState): UnwindMarks => ({
  trees: deps.compensation?.trees,
  tree: treeOf(state),
  key: UNWINDING_KEY,
});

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

/** Writes the mark, which names the undo as the tree's fence row will. */
export async function markTreeUndo(deps: AppDeps, state: TreeState, cause: unknown): Promise<void> {
  const mark = await rootMarkOf(deps, state, cause);
  const marks = { trees: deps.compensation?.trees, tree: treeOf(state), key: UNWINDING_KEY };
  await markUnwinding(marks, { ...mark, undoId: undoOf(UndoKind.Tree, state.runId).undoId });
}

/** Marks the tree's undo under way (before it starts, or before its record leaves `paused`). */
export async function markTreeUnwinding(
  deps: AppDeps,
  state: TreeState,
  cause: unknown,
): Promise<void> {
  if (canUnwind(deps)) await markTreeUndo(deps, state, cause);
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
  await markTreeUndo(deps, state, cause);
}

/** Where the undo's spend goes at once: the counters of the execution's budgets, one meter for the whole undo. */
export function undoLedgerOf(
  deps: AppDeps,
  checkpoint: CheckpointState,
): {
  readonly record: (usage: readonly UsageRecord[]) => Promise<void>;
  readonly tally: (usage: readonly UsageRecord[]) => readonly UsageRecord[];
  readonly prices: PriceHolds | undefined;
} {
  const meter =
    deps.budgets === undefined ? undefined : meterOf(deps.budgets, checkpoint.budgets ?? [], 0);
  return {
    record: async (usage: readonly UsageRecord[]): Promise<void> => {
      await meter?.record(usage);
    },
    tally: (usage: readonly UsageRecord[]): readonly UsageRecord[] => meter?.tally(usage) ?? usage,
    prices: meter,
  };
}

/** What the tree's entries are undone under: the reason, and the checkpoint they came from. */
type SitesCall = Pick<TreeUnwindCall<unknown>, "signal" | "lease"> & {
  readonly reason: CompensationReason;
  readonly stored: Pick<StoredEntries, "namespaces" | "children">;
};

/** Where the tree's entries are undone, and where their spend goes. */
interface TreeSites {
  readonly sites: TreeUndoSites;
  readonly record: (usage: readonly UsageRecord[]) => Promise<void>;
  readonly tally: (usage: readonly UsageRecord[]) => readonly UsageRecord[];
  readonly prices: PriceHolds | undefined;
}

export async function treeSitesOf(
  deps: AppDeps,
  state: TreeState,
  call: SitesCall,
): Promise<TreeSites> {
  const { signal, lease, reason, stored } = call;
  const { namespaces, children } = stored;
  const checkpoint = await treeStateOf(deps, treeOf(state));
  const owner = await deps.turns.threadOwner(deps.config.name, state.tenantId, state.threadId);
  const ownerId = owner?.owner;
  const sites: TreeUndoSites = {
    ...{ deps, state, checkpoint, ownerId, signal, lease, reason, namespaces, children },
  };
  return { sites, ...undoLedgerOf(deps, checkpoint) };
}

/** The record of an undo a stop cut off: its step may still hold its side effect, as after an undo that threw. */
export const cutOffRecordOf = (
  entry: CompensationEntry,
  reason: CompensationReason,
  at: string,
  why = "the execution was stopped while its undo was held",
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
      message: `${entry.action} is not undone: ${why}`,
    }),
  ),
  startedAt: at,
  endedAt: at,
});
