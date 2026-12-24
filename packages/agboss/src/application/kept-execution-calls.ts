import { forkIn } from "../app/fork.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import type { RoutedExecute } from "./dry-run-execute.js";
import { feedbackCallOf } from "./execution-feedback.js";

/** What the calls on a kept execution need of their instance. */
export interface KeptExecutionSources {
  readonly history: ExecutionHistoryRepository;
  readonly workflows: readonly BuiltApp[];
  /** Runs a call and settles the entries its steps logged before it returns (#1610). */
  readonly settled: <TResult>(call: () => Promise<TResult>) => Promise<TResult>;
}

/** The calls of an instance on an execution its history keeps: feedback on it (#1030) and a fork of it (#1621). */
export const keptExecutionCallsOf = (
  { history, workflows, settled }: KeptExecutionSources,
  appOf: () => Pick<AnyTenantApp, "execute">,
): Pick<AnyTenantApp, "recordFeedback" | "fork"> => ({
  ...feedbackCallOf({ history, workflows }),
  fork: async (request) =>
    settled(async () =>
      forkIn(
        {
          history,
          workflows,
          execute: async (start, input, options) =>
            (appOf().execute as RoutedExecute)(start, input, options),
        },
        request,
      ),
    ),
});
