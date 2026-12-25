import {
  COMPENSATION_TIMEOUT,
  compensationRecordsOf,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { bodiesSettled, type UnwindSite } from "../../flow/runtime/compensation/unwind.js";
import type { SharedCleanupBound } from "../../flow/runtime/interrupt-wait.js";
import type { UsageRecord } from "../../finops/usage.js";
import {
  markUndone,
  type reasonOfCause,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import { heldStopStatusOf } from "../held-stop-check.js";
import type { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { cutOffRecordOf } from "./left-undone.js";
import { undoSiteOf, type TreeUndoSites } from "./tree-undo-sites.js";

/**
 * Unwind-site construction, held-stop reason wording, and record formatting for a root tree's
 * automatic undo (`root-unwind.ts`, #1852).
 */

/** The records of the root's error event: its undos before the end, then the end's, as they ran. */
export function recordsOf(
  state: TreeState,
  known: readonly CompensationEntry[],
  closed: readonly CompensationEntry[],
  skipped: readonly CompensationRecord[] = [],
): readonly CompensationRecord[] {
  const keys = new Set(closed.map((entry) => entry.key));
  const before = known.filter((entry) => entry.executionId === state.runId && !keys.has(entry.key));
  return [...compensationRecordsOf([...before, ...closed]), ...skipped];
}

export const heldStopReasonOf = async (
  deps: AppDeps,
  tree: ReturnType<typeof treeOf>,
): Promise<string | undefined> => {
  const status = await heldStopStatusOf(deps, tree);
  if (status === "stopped") return "the execution was stopped while its undo was held";
  if (status === "missing")
    return "held-stop state could not be verified (row or store missing); not undoing";
  return undefined;
};

export interface RootUnwindContext {
  readonly tree: ReturnType<typeof treeOf>;
  readonly lost?: AbortSignal | undefined;
  readonly cleanupBound?: SharedCleanupBound | undefined;
  readonly marks: UnwindMarks;
  readonly known: readonly CompensationEntry[];
  readonly sites: TreeUndoSites;
  readonly reason: ReturnType<typeof reasonOfCause>;
  readonly record: (usage: readonly UsageRecord[]) => Promise<void>;
  readonly afterLoop: () => Promise<readonly CompensationEntry[]>;
  readonly skipBodiesWait?: boolean | undefined;
}

export function buildUnwindSite(deps: AppDeps, ctx: RootUnwindContext): UnwindSite {
  const clock = deps.clock ?? systemClock;
  return {
    tree: ctx.tree,
    lost: ctx.lost,
    cleanupBound: ctx.cleanupBound,
    skipBodiesWait: ctx.skipBodiesWait,
    covers: () => true,
    runs: () => true,
    known: ctx.known,
    undoSiteOf: (entry: CompensationEntry) => undoSiteOf(ctx.sites, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    // #1852: PassWait handles late writes; afterLoop runs the durable last look (M3).
    isSealing: false,
    isWholeRoot: () => Promise.resolve(true),
    isWholeTree: true,
    stopReasonBeforeUndo: () => heldStopReasonOf(deps, ctx.tree),
    skippedRecordOf: (entry: CompensationEntry, why: string) =>
      cutOffRecordOf(entry, ctx.reason, clock.now().toISOString(), why),
    afterLoop: ctx.afterLoop,
    record: ctx.record,
    onUndone: (entry: CompensationEntry) => markUndone(ctx.marks, entry),
  };
}

/**
 * Waits for running steps, branches, and `onInterrupted` cleanups under the one shared bound
 * (#1852) before reading the checkpoint or owed outbound calls (#1843).
 */
export function settleTreeBodies(
  deps: AppDeps,
  tree: ReturnType<typeof treeOf>,
  bound: {
    readonly lost?: AbortSignal | undefined;
    readonly cleanupBound?: SharedCleanupBound | undefined;
  },
): Promise<void> {
  return bodiesSettled({
    tree,
    lost: bound.lost,
    cleanupBound: bound.cleanupBound,
    covers: () => true,
    runs: () => true,
    known: [],
    undoSiteOf: () => {
      throw new Error("unreachable: bodiesSettled runs no undo");
    },
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock: deps.clock ?? systemClock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    isSealing: false,
    record: () => Promise.resolve(),
  });
}
