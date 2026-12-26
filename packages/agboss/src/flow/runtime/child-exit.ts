import { joinedSpend } from "../../finops/pass-spend.js";
import { holdErrorOf } from "../../app/hold-reason.js";
import { StepError } from "../../core/error-families/step-errors.js";
import { LimitError } from "../../core/error-families/limit-errors.js";
import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import { storedOutputOf, type FinalOutputDeps } from "../../pii/final-output-mask.js";
import { recordOfNode, type ComponentRecords } from "./workflow-keys.js";
import type { ComponentRecord } from "./records.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import { handedOverOf, recordedHandOver } from "../../app/handed-over.js";
import { HandOverSite } from "../../infrastructure/execution-audit-log.repository.js";
import { RecordedError } from "../../core/error-record.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import { CostReport, type UsageRecord } from "../../finops/usage.js";
import type { WorkflowRecord } from "../context/execution-context.js";
import {
  ChildExecutionStatus,
  type EndedChildRecord,
  type ChildIdentityRecord,
  type ChildLaunchRecord,
} from "./child-records.js";
import type { ExecutionStateType } from "./state.js";
import type { CarriedRecords } from "./carried-records.js";
import { childValuesHidden, maskedOwnOf, ownRecordsOf } from "./child-own.js";
import { quotedErrorRecordOf, rememberQuoted } from "../../pii/known-records.js";
import { isFailedUndo } from "./failed-undo.js";
import { isGivenUpEnd } from "./given-up.js";
import { executionScopeOf, type CarryScope } from "./carried-scope.js";
import { handSpendUp, onlySpendUp, takeSpend } from "./carried-spend.js";

/**
 * How a child execution ends for its parent (#263 S25): at a finish, its output is the parent's
 * value; an uncaught error of its own — a step's failure, its `maxSteps`, a node's `maxVisits` — is
 * wrapped into `StepError.Child`; a tree-wide limit (a budget) passes through as it is, the
 * child's spend added to it; a cancellation (the execution's, or the launch's FailFast abort) passes
 * through as `ExecutionCancelledError`. A pause and a hand-over are no end: they rise as they are.
 * Every end is a nested record for the parent's state.
 */

/** A child execution as its record and its events name it. */
export interface EndedChild {
  readonly identity: ChildIdentityRecord;
  /** Its level in the tree, from 1 at the root (#264). */
  readonly depth: number;
  readonly workflow: WorkflowRecord;
  readonly launchedBy: ChildLaunchRecord;
  readonly start: string;
  /** Its start's input as it is stored: the start DTO's sensitive fields masked (#1301). */
  readonly input: unknown;
  /** What masks its output as it is stored (#1301); without it, the graph of its `records` and no PII runtime. */
  readonly stored?: FinalOutputDeps | undefined;
  /** The child workflow's component records (#268 S93): its start's and finishes'. */
  readonly records: ComponentRecords;
}

/** The child's own spend: what its state holds past what it inherited. */
export const ownUsageOf = (
  state: ExecutionStateType | undefined,
  identity: ChildIdentityRecord,
): readonly UsageRecord[] => state?.usage.slice(identity.inheritedUsage) ?? [];

interface ChildEndInput {
  readonly status: ChildExecutionStatus;
  readonly usage: readonly UsageRecord[];
  readonly error?: unknown;
  readonly reason?: string | undefined;
  /** What its failure carried of the visit that failed (#395 S6). */
  readonly carried?: CarriedRecords;
}

type ChildEndFields =
  | {
      readonly status: ChildExecutionStatus.Finished;
      readonly finish: ComponentRecord;
      readonly output: unknown;
    }
  | { readonly status: ChildExecutionStatus.Failed; readonly error: RecordedError["record"] }
  | {
      readonly status: ChildExecutionStatus.Stopped | ChildExecutionStatus.Cancelled;
      readonly reason?: string | undefined;
      readonly error?: RecordedError["record"] | undefined;
    };

function childEndOf(
  child: EndedChild,
  state: ExecutionStateType | undefined,
  end: ChildEndInput,
): ChildEndFields {
  switch (end.status) {
    case ChildExecutionStatus.Finished:
      if (state === undefined)
        throw new TypeError(`${child.workflow.name} ended as finished without a state`);
      return {
        status: ChildExecutionStatus.Finished,
        finish: recordOfNode(child.records, state.finish),
        output: storedOutputOf(
          child.stored ?? { graph: child.records.graph },
          state.finish,
          state.output,
        ),
      };
    case ChildExecutionStatus.Failed:
      return {
        status: ChildExecutionStatus.Failed,
        error: quotedErrorRecordOf(
          end.error ?? new Error(`${child.workflow.name} failed without an error`),
        ),
      };
    case ChildExecutionStatus.Stopped:
    case ChildExecutionStatus.Cancelled:
      return {
        status: end.status,
        ...(end.reason === undefined ? {} : { reason: end.reason }),
        ...(end.error === undefined ? {} : { error: quotedErrorRecordOf(end.error) }),
      };
  }
}

/** The nested record of a child that ended. */
export function childRecordOf(
  child: EndedChild,
  state: ExecutionStateType | undefined,
  end: ChildEndInput,
): EndedChildRecord {
  const { identity } = child;
  const own = ownRecordsOf(state, end.carried);
  const hideOwn = childValuesHidden(child, state, own);
  // a child of this one may have thrown it: its values are not in this one's state
  rememberQuoted(end.error, hideOwn);
  return {
    executionId: identity.executionId,
    parentExecutionId: identity.parentExecutionId,
    rootExecutionId: identity.rootExecutionId,
    workflow: child.workflow,
    ...(identity.itemIndex === undefined ? {} : { itemIndex: identity.itemIndex }),
    depth: child.depth,
    launchedBy: child.launchedBy,
    start: recordOfNode(child.records, child.start),
    input: child.input,
    spend: CostReport.fromUsage(end.usage),
    ...maskedOwnOf(child, own, hideOwn),
    ...childEndOf(child, state, end),
  };
}

/** How a child's failure reaches its parent: what is thrown, how it is recorded, its spend. */
export interface ChildFailure {
  readonly thrown: unknown;
  readonly status: ChildExecutionStatus;
  readonly usage: readonly UsageRecord[];
  /** Spend that no error carries: reported to the parent's step directly. */
  readonly reported: readonly UsageRecord[];
}

/**
 * Whether `error` is a failure of `code`'s class rebuilt from its record (#598): it passes the
 * child's boundary as the original did — a budget's or a failed undo's, never wrapped.
 */
export const isRecordedAs = (error: unknown, code: string): error is RecordedError =>
  error instanceof RecordedError && error.record.lineage.includes(code);

/** Throws on what is no failure of the child: a pause, a hand-over, and a hold (#1458, #1763), which is the whole tree's. */
function assertOwnFailure(error: unknown, signal: AbortSignal, own: CarryScope): void {
  if (isGraphInterrupt(error)) throw error;
  const handedOver = handedOverOf(error, signal);
  // the step runs again, by the next holder or once the hold is lifted: no record is made, its spend goes up
  if (handedOver !== undefined) {
    onlySpendUp(error, own, handedOver);
    throw recordedHandOver(handedOver, HandOverSite.Child);
  }
  if (holdErrorOf(error) !== undefined) {
    onlySpendUp(error, own);
    throw error;
  }
}

/** What a child that threw `error` gives its parent; a pause, a hand-over or a hold rises as it is. */
export function childFailureOf(
  error: unknown,
  child: EndedChild,
  spent: readonly UsageRecord[],
  signal: AbortSignal,
): ChildFailure {
  const own = executionScopeOf(child.identity.executionId);
  assertOwnFailure(error, signal, own);
  // taken off the error: it may be thrown on as it is, beside what is reported (a cancel, a rebuilt budget's)
  const usage = joinedSpend(spent, takeSpend(error, own));
  const { executionId } = child.identity;
  const wrapped = (): StepError.Child =>
    new StepError.Child({
      childExecutionId: executionId,
      workflow: child.workflow,
      cause: error,
      usage,
    });
  // given up by a pass before this one (#1850): the step fails for its launch, and nothing cancels the tree
  if (!signal.aborted && isGivenUpEnd(error))
    return { thrown: wrapped(), status: ChildExecutionStatus.Cancelled, usage, reported: [] };
  if (signal.aborted || isExecutionCancelled(error)) {
    const cancelled = isExecutionCancelled(error)
      ? error
      : new ExecutionCancelledError({
          message: `child execution ${executionId} was cancelled`,
        });
    return { thrown: cancelled, status: ChildExecutionStatus.Cancelled, usage, reported: usage };
  }
  if (error instanceof LimitError.Budget) {
    // the same error, its spend completed: a tree-wide limit is never wrapped (S25)
    handSpendUp(error, usage, own);
    return { thrown: error, status: ChildExecutionStatus.Failed, usage, reported: [] };
  }
  if (isRecordedAs(error, LimitError.Budget.code))
    return { thrown: error, status: ChildExecutionStatus.Failed, usage, reported: usage };
  // a failed automatic undo passes the boundary as it is: no side path takes it (#340 S5)
  if (isFailedUndo(error))
    return { thrown: error, status: ChildExecutionStatus.Failed, usage, reported: [] };
  return { thrown: wrapped(), status: ChildExecutionStatus.Failed, usage, reported: [] };
}
