import { ExecutionError } from "../core/error-families/run-errors.js";
import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { joinedSpend } from "../finops/pass-spend.js";
import type { UsageRecord } from "../finops/usage.js";
import type { CompensationRecord } from "../flow/compensation.js";
import {
  mergedRecordsOf,
  takeCarriedRecords,
  type CarriedRecords,
} from "../flow/runtime/carried-records.js";
import { executionScopeOf } from "../flow/runtime/carried-scope.js";
import { takeSpend } from "../flow/runtime/carried-spend.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { ExecutionStoppedError } from "./lease-stopped.js";
import type { RecordedState } from "./recorded-state.js";
import { ExecutionStatus } from "./types.js";

/** How a tree ended or rests, for its record in the history (#401), and what of it no checkpoint holds (#899). */

/** How the tree stands now: its status, and the error that ended it. */
export interface HistoryEnd {
  readonly status: ExecutionHistoryStatus;
  readonly error?: unknown;
  /**
   * The undo actions that ran, when they are not all in the checkpoint: a tree whose undo a
   * takeover finished without a pass (#340 PR 4) — what its `onExecutionError` lists (#484).
   */
  readonly compensations?: readonly CompensationRecord[];
  /**
   * Calls the checkpoint does not hold: a lost run's of unknown cost, ended without a pass (#860), and
   * those of the step whose failure ended the tree (#899).
   */
  readonly lostUsage?: readonly UsageRecord[];
  /** The records of that step, its own included: no state holds them either. */
  readonly failedVisit?: CarriedRecords;
}

/** The history status of each way a pass of a tree returns. */
const HISTORY_STATUS: Readonly<Record<ExecutionStatus, ExecutionHistoryStatus>> = {
  [ExecutionStatus.Finished]: ExecutionHistoryStatus.Finished,
  [ExecutionStatus.Paused]: ExecutionHistoryStatus.Paused,
  [ExecutionStatus.Stopped]: ExecutionHistoryStatus.Stopped,
  [ExecutionStatus.Cancelled]: ExecutionHistoryStatus.Cancelled,
};

/**
 * How a tree whose pass returned stands: finished, resting paused, stopped or cancelled — the last
 * two ended, never kept as `Paused` with no end (#1341).
 */
export const historyRestOf = (status: ExecutionStatus): HistoryEnd => ({
  status: HISTORY_STATUS[status],
});

/**
 * How an error ended a tree: a cancel, or a failure — with what its undo ran, when one ran (#635:
 * a root's own undo closes its entries outside the checkpoint, so they are not in the state).
 */
export function historyEndOf(
  error: unknown,
  compensations?: readonly CompensationRecord[],
  lostUsage: readonly UsageRecord[] = [],
): HistoryEnd {
  return {
    status:
      error instanceof ExecutionStoppedError
        ? ExecutionHistoryStatus.Stopped
        : isExecutionCancelled(error)
          ? ExecutionHistoryStatus.Cancelled
          : ExecutionHistoryStatus.Failed,
    error,
    ...(compensations === undefined ? {} : { compensations }),
    ...(lostUsage.length === 0 ? {} : { lostUsage }),
  };
}

/** The kept state with the records of the step that failed after its last checkpoint. */
export const withFailedVisit = (
  values: RecordedState,
  failed: CarriedRecords | undefined,
): RecordedState =>
  failed === undefined
    ? values
    : {
        ...values,
        toolCalls: [...values.toolCalls, ...failed.toolCalls],
        retrievals: [...values.retrievals, ...failed.retrievals],
        actionCalls: [...values.actionCalls, ...failed.actionCalls],
        a2aCalls: [...values.a2aCalls, ...failed.a2aCalls],
        stepRecords: [...values.stepRecords, ...failed.steps],
      };

/** `end` with what its failure carries of the step that failed (#899), taken off it: the root's record is its last reader. */
export function withCarried(end: HistoryEnd, executionId: string): HistoryEnd {
  const { error, lostUsage = [] } = end;
  const own = executionScopeOf(executionId);
  // an undo that failed ends the tree with its own error: the step's failure is its cause — or, when it was a
  // child's undo, the error itself
  const failures =
    error instanceof ExecutionError.CompensationFailed ? [error.cause, error] : [error];
  const carried = failures.map((failure) => takeCarriedRecords(failure, own));
  const failedVisit = mergedRecordsOf(carried);
  // the error of a failed undo and its cause may name the same calls (#1872)
  const usage = failures
    .map((failure) => takeSpend(failure, own))
    .reduce((held, taken) => joinedSpend(held, taken), lostUsage);
  return { ...end, failedVisit, lostUsage: usage };
}
