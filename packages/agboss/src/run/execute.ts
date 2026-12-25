import { undrained } from "../flow/runtime/drained.js";
import { executionScopeOf } from "../flow/runtime/carried-scope.js";
import type { PassSpend } from "../finops/pass-spend.js";
import { unrecordedSpendOf } from "../flow/runtime/carried-spend.js";
import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { type Usd } from "../units/index.js";
import { ExecutionCancelledError } from "../core/errors.js";
import { ExecutionStoppedError, isPause } from "../app/lease-stopped.js";
import { handedOverOf, isHandedOver } from "../app/handed-over.js";
import { holdReasonOf } from "../app/hold-reason.js";
import { drainRecordingUsage } from "../finops/record-stream.js";
import { totalCost, type UsageRecord } from "../finops/usage.js";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { NewTurn, TurnOutcome } from "../turns/index.js";
import type { BaseCallbackHandler } from "../langchain-adapter/runnables.js";
import type { AgentExecutionDeps } from "./types.js";
import type { Compacted } from "./compaction.js";
import type { RootUnwind } from "../flow/runtime/compensation/registry.js";

export type TurnBase = Pick<
  NewTurn,
  | "runId"
  | "threadId"
  | "tenantId"
  | "workflow"
  | "task"
  | "replayOf"
  | "promptVersion"
  | "modelVersion"
  | "configVersion"
  | "configHash"
>;

/** What finishing a run needs: its deps, graph, Turn base, id, budget and spend so far. */
export interface FinishContext<TName extends string> {
  readonly deps: AgentExecutionDeps<TName>;
  readonly graph: ExecutionGraph;
  readonly base: TurnBase;
  readonly runId: string;
  readonly budgetUsd: number;
  /** Where spend goes as it happens: the Turn's list and the budgets' counters. */
  readonly record: (records: readonly UsageRecord[]) => Promise<void>;
  /** The run's usage records already in the ledger (this pass's and the passes before). */
  readonly recorded: readonly UsageRecord[];
  /** All this pass made (#1872): what the state does not hold of it is of a step that was stopped. */
  readonly made?: PassSpend | undefined;
  /** The resolved pauses this pass answered: their loops went on, they no longer wait. */
  readonly takenPauseIds?: ReadonlySet<string> | undefined;
  readonly callbacks: BaseCallbackHandler[];
  /** What the compactions did before this execution read its thread (#120 S132). */
  readonly compacted?: readonly Compacted[] | undefined;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * A run stopped by its signal reads as cancelled, whatever error the abort surfaced as — or, when
 * its instance lost the tree's lease or stopped, as `ExecutionLeaseLostError` /
 * `ApplicationStoppingError` (not a failure, #265). `failedBefore`: the failure the run had before an
 * `Immediate` pause aborted it (#1700, `failureBeforePauseOf`) — what it ends with instead.
 */
export const outcomeError = (
  thrown: unknown,
  signal: AbortSignal | undefined,
  failedBefore?: unknown,
): unknown => {
  // a pause or a stop met by a branch of a launch, as LangGraph's drain (`drained.ts`)
  const error = undrained(thrown);
  // a fenced write behind the error first (#471): the moving call rejects with it, as it is
  const handedOver = handedOverOf(error, signal);
  if (handedOver !== undefined) return handedOver;
  // #1700: an `Immediate` pause that aborted a run which had already failed (`run-failure.ts`) —
  // the run ends with its failure, never parked as the pause
  if (failedBefore !== undefined) return failedBefore;
  return signal?.aborted === true && !isExecutionCancelled(error)
    ? new ExecutionCancelledError({ message: "the run was cancelled" })
    : error;
};

/**
 * Writes the failed record of a run that failed (#265: a lost lease or an interruption writes
 * nothing — the record stays `running`, another instance owns it) and returns the error to throw.
 * A tree's pass first undoes the root (#340 S7 3, `unwind`): the record stays `running` until the
 * undo ended, then gets its final error (`ExecutionError.CompensationFailed` when an undo failed); an undo
 * handed over meanwhile writes nothing.
 */
export async function recordFailure(
  error: unknown,
  write: (ended: unknown) => Promise<unknown>,
  unwind?: RootUnwind,
): Promise<unknown> {
  // an operator's pause parks the tree (#1341c) and a framework hold freezes it (#1458): nothing undone, no record
  // written — it stays `running` until the drain parks it, so a lift can continue it from where it was
  if (isHandedOver(error) || isPause(error) || holdReasonOf(error) !== undefined) return error;
  const ended = unwind === undefined ? error : await unwind(error);
  // #1694: a holder a pause fenced undid nothing and parks — no record written, as for the pause itself
  if (isPause(ended)) return ended;
  await write(ended);
  return ended;
}

/**
 * The record of an execution while its tree moves (#265 S30): `running`, what it visited and spent
 * so far — what recovery continues when its instance dies.
 */
export const runningOutcome = (route: readonly string[], costUsd: Usd): TurnOutcome => ({
  replyWith: "",
  status: "running",
  stopReason: "",
  route,
  steps: [],
  costUsd,
});

/** The record of an execution that ended with `error`: a cancel is `cancelled` (#1341), the rest `failed`. */
export const failedOutcome = (error: unknown, spent: readonly UsageRecord[]): TurnOutcome => ({
  replyWith: "",
  status:
    error instanceof ExecutionStoppedError
      ? "stopped"
      : isExecutionCancelled(error)
        ? "cancelled"
        : "failed",
  stopReason: errorMessage(error),
  route: [],
  steps: [],
  costUsd: totalCost(spent),
});

/** LangGraph emits `{ __interrupt__ }` chunks when a run pauses; only real states carry usage. */
async function* statesOnly(
  chunks: AsyncIterable<ExecutionStateType>,
): AsyncGenerator<ExecutionStateType> {
  for await (const chunk of chunks) {
    if (Array.isArray((chunk as Partial<ExecutionStateType>).usage)) yield chunk;
  }
}

/** Drains the graph stream; a failure still records the spend it carries. */
export function drainRun(
  states: AsyncIterable<ExecutionStateType>,
  record: (records: readonly UsageRecord[]) => Promise<void>,
  // Stryker disable next-line ArrayDeclaration: a default of one string reads as the key of a record with no field at all, which no usage record is
  alreadyRecorded: readonly UsageRecord[] = [],
  executionId = "",
): Promise<ExecutionStateType> {
  return drainRecordingUsage(statesOnly(states), record, alreadyRecorded).catch(
    async (error: unknown) => {
      // also awaits the spend tallied before the failure: in the ledger before the failure is
      await record(unrecordedSpendOf(undrained(error), executionScopeOf(executionId)));
      throw error;
    },
  );
}
