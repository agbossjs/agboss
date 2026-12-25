import { holdErrorOf } from "../../../app/hold-reason.js";
import { OutboundCallError } from "../../../core/error-families/effect-errors.js";
import { StepError } from "../../../core/error-families/step-errors.js";
import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { LimitError } from "../../../core/error-families/limit-errors.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { handedOverOf, recordedHandOver } from "../../../app/handed-over.js";
import { HandOverSite } from "../../../infrastructure/execution-audit-log.repository.js";
import { ExecutionCancelledError } from "../../../core/errors.js";
import { ExecutionStoppedError } from "../../../app/lease-stopped.js";
import { drainedBy } from "../drained.js";
import { risenFromStep } from "../visit-failure.js";
import type { VisitSite } from "../visit-step.js";
import { extractRunContext } from "../../../core/run-context.js";
import { isFailedUndo } from "../failed-undo.js";
import { isGivenUpChild } from "../given-up.js";
import { isSkippedBranch } from "./branch-skip.js";
import type { LiveLaunch } from "./launch-registry.js";
import { BranchStatus, type BranchOutcomeRecord, type BranchTicket } from "./records.js";
import type { ErrorRecord } from "../../../core/error-record.js";
import { quotedErrorRecordOf } from "../../../pii/known-records.js";
import type { NodeValue } from "../scope.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { CarryScope } from "../carried-scope.js";
import { tallyCarried } from "../carried-spend.js";
import type { ExecutionLimits } from "../limits.js";
import type { ExecutionStateType } from "../state.js";
import type { QuorumMark } from "./quorum-branch.js";
import { isWithdrawn } from "./withdrawn-pauses.js";
import { isExpiredPause } from "./expired-branch.js";

/**
 * How a branch that threw ended (#273 S21, #279): `Cancelled` when its launch was aborted first (a
 * sibling failed, the quorum was decided, the deadline passed) or its pause was withdrawn (#267); `Skipped` for its own step failure
 * under `.onError(E, skip())` — or under a quorum, where a failed branch only leaves its place empty;
 * `Failed` when the undo of its child failed, whoever stopped it (#1860), and for anything else (a limit, an arbiter that threw or hung), which aborts the launch. A hand-over and a
 * cancel of the execution are no outcome of the branch: they stop the whole execution.
 */

/** Where a branch threw: its launch in this process, its ticket, whether its launch has a quorum. */
export interface BranchFailureSite {
  readonly live: LiveLaunch;
  readonly ticket: BranchTicket;
  readonly isQuorum: boolean;
}

/**
 * Whether the branch's answer was given and the launch's arbiter could not judge it (#279): it threw, or its code ran
 * past its timeout (#1877). That is no rejection, so no quorum goes on without the answer. The timeout of any other
 * code (a judge's, a router's, a guardrail's) is the branch's own failure.
 */
const isUnjudged = (error: unknown): boolean =>
  error instanceof StepError.Arbiter ||
  (error instanceof StepError.CodeTimeout && error.codeKind === "arbiter");

/** A failure of the branch's own step. A call of unknown outcome is one: it gets here only where the workflow names it (#1843). */
const isOfStep = (error: unknown): boolean =>
  (error instanceof StepError && !isUnjudged(error)) ||
  error instanceof OutboundCallError.Unreconciled;

/** The status of a branch that threw `error`. */
export function failedStatusOf(site: BranchFailureSite, error: unknown): BranchStatus {
  // before all (#1860), whatever the undo was for: the side effect it did not take back may still stand
  if (isFailedUndo(error)) return BranchStatus.Failed;
  // then (#945): a pause that expired is the branch's own outcome, though its launch was aborted by
  // the quorum's deadline by then
  if (isExpiredPause(error)) return BranchStatus.Expired;
  // a child given up before this pass is of a launch that was aborted then, whether or not this pass knows (#1850)
  const isLeft = site.live.controller.signal.aborted || isGivenUpChild(error);
  if (isLeft || isWithdrawn(error)) return BranchStatus.Cancelled;
  if (!isOfStep(error)) return BranchStatus.Failed;
  const isDropped = isSkippedBranch(site.ticket, error) || site.isQuorum;
  return isDropped ? BranchStatus.Skipped : BranchStatus.Failed;
}

/**
 * The first failed branch of a launch, one whose undo failed before any other (#1860): no `.onError` takes that failure,
 * so the join never goes on past it for a sibling's.
 */
export const firstFailedOf = (
  records: readonly BranchOutcomeRecord[],
): BranchOutcomeRecord | undefined => {
  const failed = records.filter((record) => record.status === BranchStatus.Failed);
  return (
    failed.find((record) => record.error?.code === ExecutionError.CompensationFailed.code) ??
    failed[0]
  );
};

/** The execution's own signal (`app.cancel`, the caller's signal, a hand-over), not the launch's. */
export const executionSignalOf = (config: RunnableConfig | undefined, runId: string): AbortSignal =>
  extractRunContext(config, runId).run.signal;

/** Whether the execution was stopped: by its own signal, or by the one the graph runs under. */
const isStopped = (config: RunnableConfig | undefined, runId: string): boolean =>
  executionSignalOf(config, runId).aborted || config?.signal?.aborted === true;

/**
 * An execution stopped, held or handed over reads no record of its branch: what is counted by now is all it knows
 * (#1872).
 */
export function tallyStopped(
  run: {
    readonly config: RunnableConfig | undefined;
    readonly state: Pick<ExecutionStateType, "runId">;
    readonly answered: readonly UsageRecord[];
    readonly deps: { readonly limits: Pick<ExecutionLimits, "budgets"> };
  },
  error: unknown,
  scope: CarryScope,
): void {
  const isCutShort =
    isStopped(run.config, run.state.runId) ||
    holdErrorOf(error) !== undefined ||
    handedOverOf(error, run.config?.signal) !== undefined;
  if (isCutShort) tallyCarried(error, scope, run.deps.limits.budgets, run.answered);
}

/**
 * A hand-over and a cancel of the execution (S21): thrown as they are — never recorded, never
 * `Skip`ped, never taken by `.onError(…)`. A fenced write behind the branch's `error` (#471) is a
 * hand-over too, and wins over the signal's reason.
 */
export function passThroughStops(
  config: RunnableConfig | undefined,
  runId: string,
  error?: unknown,
  frame?: VisitSite["frame"],
): void {
  // the branch runs again; one that failed before its visit began spent nothing
  const rise = <T>(raised: T): T =>
    frame === undefined ? raised : risenFromStep(frame, error, raised);
  const handedOver = handedOverOf(error, config?.signal);
  if (handedOver !== undefined) throw recordedHandOver(rise(handedOver), HandOverSite.Branch);
  // a hold (#1458, #1763): the branch runs again once it is lifted, so it is no branch that failed
  if (holdErrorOf(error) !== undefined) throw rise(error);
  if (isStopped(config, runId))
    throw new ExecutionCancelledError({
      message: "the execution was cancelled during a parallel launch",
    });
}

/**
 * An `AfterStep` pause or stop (#1341b, #1341c) aborts no signal: it refused the branch's next step
 * (`FrameLease.enterStep`), so nothing of the branch failed. It ends the pass, once the branches in
 * flight beside it ended their steps and saved them — unless the launch was aborted first: the branch
 * is cancelled then, like every branch still running.
 */
export function passThroughRefused(live: LiveLaunch, error: unknown): void {
  if (error instanceof ExecutionStoppedError && !live.controller.signal.aborted)
    throw drainedBy(error);
}

/** How a branch ended, as its record keeps it. */
export interface EndedBranch {
  readonly status: BranchStatus;
  readonly value?: NodeValue;
  readonly read: readonly string[];
  readonly error?: ErrorRecord;
  readonly mark?: QuorumMark;
}

/**
 * The error a branch's record keeps. A cancelled branch failed at nothing of its own (#644): its launch was aborted, and
 * whoever aborted it has the error — but a child given up by an earlier pass keeps its own (`leftBehind`).
 */
export const keptErrorOf = (status: BranchStatus, failure: unknown): Pick<EndedBranch, "error"> =>
  status === BranchStatus.Cancelled && !isGivenUpChild(failure)
    ? {}
    : { error: quotedErrorRecordOf(failure) };

/** The branch of a child given up for a failure no record may hold (#1850): its instance was lost before it saved one. */
export const leftBehind = (
  records: readonly BranchOutcomeRecord[],
): BranchOutcomeRecord | undefined =>
  records.find(({ status, error }) => status === BranchStatus.Cancelled && error !== undefined);

/** The branch's outcome record: what the join reads. */
export const branchRecordOf = (
  launchId: string,
  index: number,
  end: EndedBranch,
): BranchOutcomeRecord => ({
  launchId,
  index,
  status: end.status,
  ...(end.value === undefined ? {} : { value: end.value }),
  read: end.read,
  ...(end.error === undefined ? {} : { error: end.error }),
  ...end.mark,
});

/**
 * The errors of failed branches across the passes of one process (#267 AC10): a `FailFast`
 * failure withdraws its paused siblings, and the join runs in the next pass — a new graph, a new
 * registry — so the error the branch threw is kept here, as it was thrown, for the join to route
 * (`.onError`) and rethrow. One per workflow of an application instance; a launch's entries go
 * with its join, an execution's with its tree. Another instance has the branch's record only.
 */
export class BranchErrors {
  readonly #errors = new Map<string, unknown>();

  keep(launchId: string, index: number, error: unknown): void {
    this.#errors.set(`${launchId}#${String(index)}`, error);
  }

  /** The error the branch threw, when this process ran it. */
  find(launchId: string, index: number): unknown {
    return this.#errors.get(`${launchId}#${String(index)}`);
  }

  /** Forgets a launch's errors (its join read them). */
  forgetLaunch(launchId: string): void {
    for (const key of this.#errors.keys())
      if (key.startsWith(`${launchId}#`)) this.#errors.delete(key);
  }

  /** Forgets an execution's errors (its tree ended); a launch id starts with the execution's id. */
  forgetExecution(executionId: string): void {
    for (const key of this.#errors.keys()) {
      if (key.startsWith(`${executionId}:`)) this.#errors.delete(key);
    }
  }
}

/**
 * What a branch failed with (#338): stopped by an exhausted budget, the `LimitError.Budget` that
 * aborted its calls — whatever error the abort surfaced as —; else (its own limit too) its error.
 */
export const failureOfBranch = (budgetStop: AbortSignal | undefined, error: unknown): unknown =>
  budgetStop?.aborted === true && !(error instanceof LimitError)
    ? (budgetStop.reason as unknown)
    : error;
