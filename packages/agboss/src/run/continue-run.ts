import type { ExecutionBudgetRecord } from "../budgets/execution-budgets.js";
import type { ExecutionDeadline } from "../budgets/execution-deadline.js";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { joinedSpend } from "../finops/pass-spend.js";
import type { UsageRecord } from "../finops/usage.js";
import { executionGraphOf, type ExecutionGraph } from "../flow/runtime/build.js";
import { turnTaskOf } from "./stateless-task.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { lostBeforeOf, lostSpendConfig } from "../flow/runtime/lost-spend-store.js";
import { outcomeError, type TurnBase } from "./execute.js";
import { continuedExecutionBudgets, recorder } from "./run-budgets.js";
import { recordEnd } from "./ended-record.js";
import { finishRun } from "./finish.js";
import { endedPass } from "./lost-spend.js";
import { streamConfig } from "./stream-config.js";
import type { AgentExecutionOutput, AgentExecutionDeps, AgentExecutionOptions } from "./types.js";
import { executionVersions } from "./versions.js";
import { failureBeforePauseOf } from "../flow/runtime/run-failure.js";

/** What continuing an execution needs to know of it: its ids, record, start, budget and spend so far. */
export interface ContinuedRun {
  readonly runId: string;
  readonly threadId: string;
  /** The tenant of its thread (#261); its context values come back from its checkpoint. */
  readonly tenantId: string;
  /** Its record (a Turn), completed when this pass ends. */
  readonly turnId: string;
  readonly start: string;
  readonly startInput: unknown;
  readonly budgetUsd: number;
  /** Its budgets, as it keeps them in its state (the amounts read at its start). */
  readonly budgets: readonly ExecutionBudgetRecord[] | undefined;
  /** What it spent before this pass, already in the ledger. */
  readonly spent: readonly UsageRecord[];
  /** What of `spent` its state does not hold: its waiting steps' (#1872). They give it to the state once they end. */
  readonly waiting?: readonly UsageRecord[] | undefined;
  /** The resolved pauses this pass answers (a resume's); none for a recovery. */
  readonly takenPauseIds?: ReadonlySet<string>;
  /** Its deadline (#398 PR 2), as its state keeps it. */
  readonly deadline?: ExecutionDeadline | undefined;
  /** Its context values, as its state keeps them: the sensitive ones are hidden in this pass's trace. */
  readonly contexts: ExecutionContextValues | undefined;
}

/** Streams the pass, recording spend as it happens; returns the last state. */
export type ContinuedPass = (
  graph: ExecutionGraph,
  streaming: ReturnType<typeof streamConfig>,
  record: (records: readonly UsageRecord[]) => Promise<void>,
  meter?: { remaining(): number; remainingTokens(): number },
) => Promise<ExecutionStateType>;

export type ContinueOptions = Omit<AgentExecutionOptions, "replayOf" | "runId" | "contexts">;

/**
 * One more pass of an execution that already ran (a resume with its decision, or recovery from
 * its last checkpoint, #265 S30): same run id, same record, the same budgets — the amounts read at
 * its start, their counters read anew. Spend recorded before is not recorded again; a failure
 * completes the record.
 */
const continuedTurnBase = async <TName extends string>(
  run: ContinuedRun,
  deps: AgentExecutionDeps<TName>,
): Promise<TurnBase> => ({
  runId: run.runId,
  threadId: run.threadId,
  tenantId: run.tenantId,
  workflow: deps.config.name,
  task: await turnTaskOf(deps, run.start, run.startInput),
  replayOf: null,
  ...executionVersions(deps),
});

async function prepareContinue<TName extends string>(
  run: ContinuedRun,
  deps: AgentExecutionDeps<TName>,
) {
  const { runId, threadId, tenantId } = run;
  const lostBefore = await lostBeforeOf(
    deps,
    { tenantId, rootExecutionId: runId },
    runId,
    run.spent,
  );
  const before = [...run.spent, ...lostBefore];
  const budgets = await continuedExecutionBudgets(
    deps,
    run.budgets,
    before,
    run.deadline,
    tenantId,
  );
  const graph = executionGraphOf(deps, { budgets: budgets.meter });
  const base = await continuedTurnBase(run, deps);
  return { lostBefore, before, budgets, graph, base, ids: { runId, threadId, tenantId } };
}

export async function continueRun<TName extends string>(
  run: ContinuedRun,
  deps: AgentExecutionDeps<TName>,
  options: ContinueOptions,
  pass: ContinuedPass,
): Promise<AgentExecutionOutput> {
  const { runId, threadId, tenantId, turnId } = run;
  const spent: UsageRecord[] = [];
  const { lostBefore, before, budgets, graph, base, ids } = await prepareContinue(run, deps);
  const record = recorder(budgets.meter, spent);
  let streaming: ReturnType<typeof streamConfig> | undefined;
  try {
    const identity = { threadId, tenantId, runId, input: run.startInput, contexts: run.contexts };
    streaming = streamConfig(deps, identity, {
      ...options,
      configurable: { ...options.configurable, ...lostSpendConfig(lostBefore) },
    });
    const state = await pass(graph, streaming, record, budgets.meter);
    const { budgetUsd, takenPauseIds } = run;
    const context = { deps, graph, base, runId, budgetUsd, record, takenPauseIds };
    const spend = { made: budgets.meter.made, recorded: joinedSpend(before, spent) };
    return await finishRun({ ...context, ...spend, callbacks: streaming.callbacks }, state, turnId);
  } catch (error) {
    const failedBefore = failureBeforePauseOf(streaming, runId, error);
    const cause = outcomeError(error, options.signal, failedBefore);
    const ending = {
      ...ids,
      meter: budgets.meter,
      spent,
      held: run.spent,
      waiting: run.waiting,
      lostBefore,
    };
    throw await endedPass(deps, { ...ending, thrown: error, cause }, (ended) =>
      recordEnd(deps, run, { error: ended, spent: joinedSpend(before, spent) }),
    );
  }
}
