import type { Class } from "../components/injection.js";
import { nameOf, type ComponentName } from "../components/name-of.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import type { ExecutionOutput, FinishedExecutionOutput } from "./execution-output.js";
import { ExecutionStatus } from "./types.js";

/**
 * Narrows an `ExecutionOutput` (or `WorkflowExecutionOutput`) to a specific `@WorkflowFinish`
 * class (#1341): checks `status === ExecutionStatus.Finished` and `finish.name === nameOf(finish)`.
 */
export function isFinish<TResult extends ExecutionOutput, TFinish extends Class>(
  result: TResult,
  finish: TFinish,
): result is [Extract<TResult, FinishedExecutionOutput<unknown, ComponentName<TFinish>>>] extends [
  never,
]
  ? Extract<TResult, FinishedExecutionOutput> extends never
    ? never
    : Extract<TResult, FinishedExecutionOutput> & {
        readonly finish: ComponentRecord<ComponentName<TFinish>>;
      }
  : Extract<TResult, FinishedExecutionOutput<unknown, ComponentName<TFinish>>> {
  return result.status === ExecutionStatus.Finished && result.finish.name === nameOf(finish);
}
