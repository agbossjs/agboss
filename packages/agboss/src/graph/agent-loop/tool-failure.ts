import { handedOverOf, interruptFencedOf, isHandedOver } from "../../app/handed-over.js";
import { holdReasonOf } from "../../app/hold-reason.js";
import { isPause } from "../../app/lease-stopped.js";
import { errorRecordOf } from "../../core/error-record.js";
import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import type { UsageRecord } from "../../finops/usage.js";
import {
  carrySpend,
  replaceSpend,
  spendNotIn,
  unrecordedSpendOf,
} from "../../flow/runtime/carried-spend.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import type { AgentLoopDeps } from "./deps.js";
import type { AgentLoopUpdate, ToolTask } from "./state.js";
import { keepStopCause } from "./tool-stops.js";

/**
 * A tool call whose failure fails the step (#899): a file of its result that is over a limit, that cannot be
 * read, transcribed or redacted, a guardrail that could not check it, a reranking that must not be skipped.
 * The task never throws it: a throw drops what the move's other calls did and spent. It stores the failure
 * as a stopped call's (#384), and the collect node, which holds the whole move, fails the step with it.
 */

/** What a call did before it failed. */
export interface CallSoFar {
  /** The spend it reported, tallied. */
  readonly usage: UsageRecord[];
  /** Spend of its result's masking, not tallied yet. */
  untallied: readonly UsageRecord[];
  /** Its record, once its tool ended. */
  record?: () => ToolCallRecord;
  searches: readonly RagCallBody[];
}

/** Whether the step failed: not a pause, a cancel, a hold or work handed over — those stop the task at once. */
const isStepFailure = (error: unknown, signal: AbortSignal | undefined): boolean =>
  signal?.aborted !== true &&
  handedOverOf(error, signal) === undefined &&
  !isHandedOver(error) &&
  interruptFencedOf(error) === undefined &&
  !isExecutionCancelled(error) &&
  !isPause(error) &&
  holdReasonOf(error) === undefined;

/** The failed call as its task stores it; what is no failure of the step is thrown on, with what the loop spent. */
export function failedTaskOf(
  deps: Pick<AgentLoopDeps, "budgets">,
  task: ToolTask,
  error: unknown,
  call: CallSoFar & { readonly signal: AbortSignal | undefined },
): AgentLoopUpdate {
  if (isGraphInterrupt(error)) throw error;
  const loop = task.budget?.loop ?? [];
  const own = [...call.usage, ...deps.budgets.tally(call.untallied)];
  if (!isStepFailure(error, call.signal)) {
    carrySpend(error, [...loop, ...own]);
    throw error;
  }
  keepStopCause(task.runId, task.callId, error);
  const { callId, tool } = task;
  const { searches } = call;
  // the state's from now on, so a restart before the collect node keeps it; the error gets the tallied records
  const carried = unrecordedSpendOf(error);
  const ofError = deps.budgets.tally(spendNotIn(carried, loop));
  if (carried.length > 0) replaceSpend(error, [...loop, ...ofError]);
  const stored = { callId, tool, content: "", failure: errorRecordOf(error) };
  return {
    results: { [callId]: { ...stored, ...(searches.length === 0 ? {} : { searches }) } },
    ...(call.record === undefined ? {} : { callRecords: { [callId]: call.record() } }),
    usage: [...own, ...ofError],
  };
}
