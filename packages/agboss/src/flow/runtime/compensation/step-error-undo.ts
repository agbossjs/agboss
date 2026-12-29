import { ExecutionError } from "../../../core/error-families/run-errors.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
  type CompensationEntry,
} from "../../compensation.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { FrameSpec } from "../../context/frame.js";
import { rootFactsOf } from "../../context/frame.js";
import type { ExecutionStateType } from "../state.js";
import type { VisitDeps } from "../visit.js";
import { heldUndoSiteOf, isHeldOpen } from "./held-entries.js";
import type { FailedAt } from "./failed-at.js";
import { assertNotStopped } from "./stopped-tree.js";
import { undoOf, UndoKind } from "./undo-names.js";
import { unwound } from "./unwind.js";
import { markUndone, withUndoneMarks, type UndoneMarks } from "./unwinding-marks.js";

/**
 * The automatic undo of what a plain step's failure leaves held from its children (#1281, D8): when a
 * step of a parent fails and its `.onError` takes the error, the open entries its finished children
 * moved up to it (`!isOwnEntry`, held by this execution) are undone BEFORE the side path's first node —
 * newest first by the tree's durable order, each in its child's own workflow and container, as a
 * failed join does — because a side path can name its own workflow's undo actions only, never a child's.
 * The parent's own entries stay the side path's to undo (`[flow.uncompensated-action]`). A child the
 * side path itself launches opens its entries after this, and commits them normally. Durable once like
 * every automatic undo (#607): each success is marked done in the tree's store before the next, and a
 * step run again after a crash reads the entries through the marks and undoes nothing twice.
 */

/** What the failed step's visit adds: the entries closed (as the undo ended) and the undo's spend. */
export interface HeldEntriesUndone {
  readonly compensations: readonly CompensationEntry[];
  readonly usage: readonly UsageRecord[];
}

/** Where a step's failure undoes what its children held. */
export interface StepErrorSite {
  readonly state: ExecutionStateType;
  readonly frame: FrameSpec;
  readonly deps: VisitDeps;
  readonly clock: Clock;
  /** The failure the `.onError` took: the cause of a `ExecutionError.CompensationFailed`. */
  readonly cause: unknown;
  /** Where the failure came up: the step itself when absent. */
  readonly failedAt?: FailedAt | undefined;
  /** A limit held the step back before it ran. */
  readonly isHeldBack?: boolean | undefined;
}

/** Builds the `UndoSite` base for a failed step's held child entries. */
const heldUndoBaseOf = (site: StepErrorSite) => {
  const { state, frame, deps, clock } = site;
  return {
    graph: deps.graph,
    container: deps.container,
    components: deps.components,
    observer: deps.observer,
    execution: frame.execution,
    clock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    interruptTimeout: deps.compensation?.interruptTimeout,
    stepEntries: deps.stepEntries,
    reason: CompensationReason.StepFailed,
    // #1713: an undo's DecisionModel / Embeddings read through the workflow's policies
    pii: deps.pii,
    run: { contexts: state.contexts, piiKey: state.piiKey, piiTokens: state.piiTokens },
  };
};

/**
 * Undoes the held child entries before the side path: the entries closed and the undo's spend for the
 * visit's update, or `ExecutionError.CompensationFailed` (never taken by a side path) when an undo failed.
 */
export async function undoneHeldEntries(site: StepErrorSite): Promise<HeldEntriesUndone> {
  const { state, frame, deps } = site;
  const { execution } = frame;
  const { executionId } = execution;
  const covers = isHeldOpen(executionId);
  const tree: ExecutionTree = {
    tenantId: execution.tenant.tenantId,
    rootExecutionId: rootFactsOf(execution).executionId,
  };
  const marks: UndoneMarks = { trees: deps.compensation?.trees, tree };
  const known = await withUndoneMarks(marks, state.compensations.filter(covers));
  const undo = heldUndoBaseOf(site);
  const record = (usage: readonly UsageRecord[]): Promise<void> =>
    deps.limits.budgets.record(usage);
  const { closed, usage, failures, finish } = await unwound({
    tree,
    beginning: {
      undo: undoOf(UndoKind.Step, frame.step.idempotencyKey),
      lease: execution.lease,
      cause: site.cause,
      reason: undo.reason,
      ...(site.failedAt === undefined ? {} : { failedAt: site.failedAt }),
      isHeldBack: site.isHeldBack === true,
    },
    covers,
    runs: () => false,
    known,
    others: state.compensations,
    goesOn: execution.executionId,
    undoSiteOf: (entry) => heldUndoSiteOf(undo, deps, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock: site.clock,
    timeout: undo.timeout,
    isSealing: false,
    budgets: deps.limits.budgets,
    prices: deps.limits.budgets,
    record,
    tally: (spent) => deps.limits.budgets.tally(spent),
    onUndone: (entry) => markUndone(marks, entry),
  });
  if (failures.length > 0) {
    await record(usage);
    await assertNotStopped(execution.lease, tree);
    throw new ExecutionError.CompensationFailed({ failures, cause: site.cause });
  }
  await finish();
  // undone by an earlier pass of this visit: its mark closes it, nothing runs again
  const earlier = known.filter((entry) => entry.status === CompensationEntryStatus.Closed);
  return { compensations: [...earlier, ...closed], usage };
}
