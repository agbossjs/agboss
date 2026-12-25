import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import type { RunContext } from "../../core/run-context.js";
import type { GraphDeps } from "../../graph/deps.js";
import { executionScopeOf, stepScopeOf } from "./carried-scope.js";
import { carrySpend, takeSpend } from "./carried-spend.js";
import { carriedRecordsOf, takeCarriedRecords } from "./carried-records.js";
import { compensationRecordsOf, type CompensationRecord } from "../compensation.js";
import { canHoldEntries, isChildsEntry } from "./compensation/held-entries.js";
import { childValuesHidden, ownRecordsOf } from "./child-own.js";
import { rememberQuoted } from "../../pii/known-records.js";
import type { Frame } from "../context/frame.js";
import type { ExecutionEvent } from "../observers/execution-event.js";
import type { ChildGraph } from "./child.js";
import {
  childFailureOf,
  childRecordOf,
  ownUsageOf,
  type ChildFailure,
  type EndedChild,
} from "./child-exit.js";
import { isFailedUndo } from "./failed-undo.js";
import { givenUpEnd, wasGivenUp } from "./given-up.js";
import type { ExecutionStateType } from "./state.js";
import { handedOverOf, recordedHandOver } from "../../app/handed-over.js";
import { HandOverSite } from "../../infrastructure/execution-audit-log.repository.js";
import { isFailureClaimed } from "./child-reentry.js";
import { assertNotParked, childEndCauseOf } from "./child-parked.js";
import { stoppedEndOf } from "./child-stopped.js";
import { lazyLoad } from "../../infrastructure/clock.js";

/**
 * A child execution that threw, as its parent's step sees it (#263 S25): undone first (#340 Q2,
 * `compensation/child-unwind.ts`, loaded only for a child whose workflow declares an undo), its
 * record and spend kept, its error event observed, its failure thrown — `ExecutionError.CompensationFailed`
 * as it is (S5).
 */

/**
 * Who announces a child's end (#562): the pass that ended it, never one that reads an end that came
 * before it. An `AnyWorker` child's finish is announced by the worker whose completion of its queue
 * row won (`app/remote/child-end-event.ts`), never by its parent. A child on its parent's instance is
 * announced by the parent's pass that ran it to its end — its finish, or a failure of its own — and a
 * remote child's failure by the parent's pass that waited for it (the undo runs there): a pass that
 * re-enters the step and finds the child already ended announces nothing. And only while that pass
 * still holds the tree's lease: a holder whose lease is no longer live — frozen past it, taken over —
 * stops at the announcement as at any step's write (a hand-over), announcing nothing. A failure is
 * also claimed in the tree's store first (#596, `isFailureClaimed`): of every pass that sees it — the
 * first, one that finished its interrupted undo, a re-entry that ran the step again — the winner of
 * the claim announces it, and once claimed a re-entry repeats it without running the step.
 */
export function assertAnnouncing(frame: Frame): void {
  try {
    // its own fence (#533, its monotonic clock): no store round trip, no cancel check here
    frame.execution.lease?.assertHeld();
  } catch (error) {
    const handedOver = handedOverOf(error, frame.execution.signal);
    if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.Child, frame);
    throw error;
  }
}

/** The child's events: its own id, its parent and its root. */
export const eventOf = (frame: Frame, child: EndedChild): ExecutionEvent => ({
  executionId: child.identity.executionId,
  parentExecutionId: child.identity.parentExecutionId,
  rootExecutionId: child.identity.rootExecutionId,
  threadId: frame.execution.threadId,
  tenantId: frame.execution.tenant.tenantId,
  workflow: child.workflow,
});

/** A parent's side of one child execution: its deps, its step's frame, the child's undo (#340). */
export interface ChildParent {
  readonly deps: GraphDeps<string>;
  readonly frame: Frame;
  readonly undo: ChildUndo;
}

/** What the child's automatic undo needs besides its error (#340): the child's graph and run. */
export interface ChildUndo {
  readonly child: Pick<ChildGraph, "deps" | "workflow">;
  readonly run: RunContext;
  readonly checkpointer?: BaseCheckpointSaver | undefined;
  readonly budgets?: BudgetMeter | undefined;
}

/**
 * A child that ended without a finish undoes its own open entries first (#340 Q2): the error its
 * parent gets — `ExecutionError.CompensationFailed` when an undo failed (S5) — and the entries it closed, kept
 * in the parent's state with the error. Loaded only for a child that can open one.
 */
async function undoneChild(
  parent: ChildParent,
  ended: EndedChild,
  thrown: unknown,
  run: {
    readonly last: ExecutionStateType | undefined;
    readonly config: RunnableConfig;
    readonly error: unknown;
    readonly isAlone: boolean | undefined;
  },
): Promise<{ readonly thrown: unknown; readonly compensations: readonly CompensationRecord[] }> {
  const { child } = parent.undo;
  const held = run.last?.compensations ?? [];
  const own = held.filter((entry) => isChildsEntry(entry, ended.identity.executionId));
  // its own undoable actions, or a child of it at any depth that can move one up (#1281b)
  if (!canHoldEntries(child.deps)) return { thrown, compensations: compensationRecordsOf(own) };
  const { unwoundChild } = await lazyLoad(import("./compensation/child-unwind.js"));
  const unwound = await unwoundChild(
    {
      ...{ deps: child.deps, workflow: child.workflow, run: parent.undo.run },
      executionId: ended.identity.executionId,
      parent: parent.frame,
      config: run.config,
      checkpointer: parent.undo.checkpointer,
      budgets: parent.undo.budgets,
      last: held,
      ...{ error: run.error, isAlone: run.isAlone },
      // #1713: the child's contexts, key and tokens: what its undo's model calls read with
      state: run.last,
    },
    thrown,
  );
  parent.frame.services.keepCompensations?.(unwound.closed);
  return {
    thrown: unwound.thrown,
    compensations: compensationRecordsOf([...own, ...unwound.closed]),
  };
}

/**
 * The child's spend that the error it raises does not carry, reported to its parent's step: a failed undo carries none,
 * whatever failure it is the undo of (#1872).
 */
function keptForParent(parent: ChildParent, failure: ChildFailure, raised: unknown): void {
  const isUndoFailed = isFailedUndo(raised);
  // the undo's error has the child's own failure as its cause: what that one carries is reported here
  if (isUndoFailed) takeSpend(failure.thrown, stepScopeOf(parent.frame));
  const reported = isUndoFailed ? failure.usage : failure.reported;
  for (const record of reported) parent.frame.services.reportUsage?.(record);
}

/** What the claim of a child's failure keeps of it (#596): its own error, or the cancel that ended it. */
const claimedCauseOf = ({ thrown }: ChildFailure, error: unknown): unknown =>
  isExecutionCancelled(thrown) ? thrown : error;

/**
 * A child that threw: undone, its record and spend kept, its error event, its failure as the parent sees it. An operator's
 * pause is no end of it: it rises before any of that (`child-parked.ts`).
 */
export async function failedChild(
  parent: ChildParent,
  ended: EndedChild,
  thrown: {
    readonly error: unknown;
    readonly last: ExecutionStateType | undefined;
    /** Whether this pass announces the failure (#562, `assertAnnouncing`, `child-failure.ts`). */
    readonly announces: boolean;
    /** Nobody runs or undoes what is below the child any more (#1850): `ChildUnwindSite.isAlone`. */
    readonly isAlone?: boolean;
  },
  config: RunnableConfig,
): Promise<never> {
  const { frame } = parent;
  const { last } = thrown;
  const signal = config.signal ?? new AbortController().signal;
  const met = childEndCauseOf(thrown.error, signal);
  await assertNotParked(parent, ended.identity, met, signal);
  // #1861: in a stopped tree nothing of it is undone, whatever it failed with
  const error = await stoppedEndOf(parent, ended.identity, met, signal);
  const failure = childFailureOf(error, ended, ownUsageOf(last, ended.identity), signal);
  // before anything of it is stored: its undo's mark and its claimed failure are the tree's, which has none of its values
  const scope = executionScopeOf(ended.identity.executionId);
  const own = ownRecordsOf(last, carriedRecordsOf(error, scope));
  rememberQuoted(error, childValuesHidden(ended, last, own));
  const undone = await undoneChild(parent, ended, failure.thrown, {
    ...{ last, config, error },
    isAlone: thrown.isAlone,
  }).catch((met: unknown) => {
    // a hold or a hand-over cut the undo: it takes up what the child spent, as one of the child's own does
    carrySpend(met, failure.usage, stepScopeOf(frame));
    throw met;
  });
  const raised = undone.thrown;
  keptForParent(parent, failure, raised);
  // the failed visit's calls and step, carried by the child's own error (#395 S6), are the child's
  const carried = takeCarriedRecords(error, scope);
  frame.services.recordChild?.(childRecordOf(ended, last, { ...failure, error: raised, carried }));
  // what the child masked stays revealable by the parent's side path (#120)
  if (last !== undefined) frame.services.keepPiiTokens?.(last.piiTokens);
  if (!thrown.announces) throw raised;
  assertAnnouncing(frame);
  // #596: one pass of all that saw it wins the claim; its fence checked again after the round trip
  const { tenantId } = frame.execution.tenant;
  const isLeft = wasGivenUp(error, signal);
  const cause = isLeft ? givenUpEnd(ended.identity.executionId) : claimedCauseOf(failure, error);
  if (!(await isFailureClaimed(parent.deps, ended.identity, tenantId, cause))) throw raised;
  assertAnnouncing(frame);
  const asError = raised instanceof Error ? raised : new Error(String(error));
  const { compensations } = undone;
  // the child's event, masked by its own chain like its steps' (#1150), never by its parent's alone
  await parent.undo.child.deps.observer?.onExecutionError({
    ...eventOf(frame, ended),
    error: asError,
    compensations,
  });
  throw raised;
}
