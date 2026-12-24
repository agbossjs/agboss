import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { runtimeGraphOf } from "../../../src/flow/runtime/graph-model.js";
import type { ExecutionRecord } from "../../../src/flow/runtime/execution-record.js";
import { bareRecordOf, ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ForkGraph, ForkSource } from "../../../src/app/fork-types.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import type { Class } from "../../../src/components/injection.js";
import { definedOf } from "../../../src/infrastructure/clock.js";

/** The runtime graph of a workflow, as the fork reads it. */
export function graphOf(workflow: Class): ForkGraph {
  const { analysis } = checkWorkflow(workflow);
  return runtimeGraphOf(definedOf(analysis, "an analysed workflow"), [], workflow);
}

/** A kept record's parts the fork reads, made of the `result.record` of a run. */
export const sourceOf = (
  record: ExecutionRecord,
  start: { readonly name: string; readonly input: unknown },
  more: Partial<ForkSource> = {},
): ForkSource => ({
  executionId: "source-1",
  status: ExecutionHistoryStatus.Finished,
  start: bareRecordOf(start.name, ComponentKind.WorkflowStart),
  input: start.input,
  steps: record.steps,
  scope: record.scope,
  outdatedValues: record.outdatedValues,
  compensations: record.compensations,
  ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
  ...more,
});
