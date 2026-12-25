import { extractRunContext } from "../../../core/run-context.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { FrameSpec } from "../../context/frame.js";
import type { VisitDeps } from "../visit.js";

/** Combines the run's signal, launch abort signal, and optional lease signal. */
export const branchSignalOf = (
  executionSignal: AbortSignal,
  launchSignal: AbortSignal,
  leaseSignal?: AbortSignal,
): AbortSignal =>
  AbortSignal.any(
    leaseSignal === undefined
      ? [executionSignal, launchSignal]
      : [executionSignal, launchSignal, leaseSignal],
  );

/** The run's config with `signal` in place of the execution's, preserving `executionSignal` (#1341). */
export function branchConfigOf(
  config: RunnableConfig | undefined,
  signal: AbortSignal,
  runId: string,
  executionSignal?: AbortSignal,
): RunnableConfig {
  const { run } = extractRunContext(config, runId);
  const ownSignal = executionSignal ?? run.executionSignal ?? run.signal;
  return {
    ...config,
    signal,
    configurable: {
      ...config?.configurable,
      run: { ...run, signal, executionSignal: ownSignal },
    },
  };
}

/** The pass's `exhausted` signal, unless a budget was exhausted before the branch started. */
export function budgetStopOf(deps: VisitDeps): AbortSignal | undefined {
  const { exhausted } = deps.limits.budgets;
  return exhausted.aborted ? undefined : exhausted;
}

/** The step's frame with the budget's stop on its `executionContext.signal`. */
export function withBudgetStop(frame: FrameSpec, budgetStop: AbortSignal | undefined): FrameSpec {
  if (budgetStop === undefined) return frame;
  const signal = AbortSignal.any([frame.execution.signal, budgetStop]);
  return { ...frame, execution: Object.freeze({ ...frame.execution, signal }) };
}
