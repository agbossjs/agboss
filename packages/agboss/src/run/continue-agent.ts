import { recordEnd } from "./ended-record.js";
import { withLink } from "../tracing/trace-origin.js";
import { takeoverLinkOf } from "../tracing/takeover-link.js";
import { AGBossError, type MessageErrorOptions } from "../core/errors.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { continueRun, type ContinueOptions } from "./continue-run.js";
import { drainRun } from "./execute.js";
import { settledAfterGraph } from "./pass-wait.js";
import { hasGraphEnded } from "./graph-end.js";
import { totalCost } from "../finops/cost-report.js";
import { systemClock } from "../infrastructure/clock.js";
import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import { memoryBeforeRun } from "./compact-before-run.js";
import { inStartFrame, readingGraphOf } from "./run-budgets.js";
import { runConfig } from "./paused.js";
import type { AgentExecutionOutput, AgentExecutionDeps } from "./types.js";

/** The record of an interrupted execution recovery continues: its run, thread, tenant and record id. */
export interface InterruptedRun {
  readonly runId: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly turnId: string;
  /** The workflow version it started on (its record's). */
  readonly startedVersion: string;
}

/**
 * An interrupted execution with nothing to continue from: it stopped before its first checkpoint
 * (its start input was never saved), so its record is completed as failed.
 */
export class NothingToRecoverError extends AGBossError {
  static override readonly code = "execution.nothing-to-recover" as const;
  declare readonly code: typeof NothingToRecoverError.code;
  override name = "NothingToRecoverError";

  constructor(options: MessageErrorOptions) {
    super(options.message, options);
  }
}

/** The channel LangGraph's hidden first task reads the run's input from. */
const START_CHANNEL = "__start__";

/**
 * Whether the checkpoint holds the run's input but not its effect: the state channels still hold
 * their defaults (an empty `start`) because the first task's writes were not saved.
 */
export const isInitialUnapplied = (values: Partial<ExecutionStateType>): boolean =>
  values.start === "";

/** `values` with the run's initial state (what its first `stream` was given) laid over the defaults. */
export function withInitial(
  values: Partial<ExecutionStateType>,
  initial: Partial<ExecutionStateType> | undefined,
): Partial<ExecutionStateType> {
  return initial === undefined ? values : { ...values, ...initial };
}

/** The initial state the run was started with, as its first checkpoint keeps it; none when it has none. */
async function initialOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<Partial<ExecutionStateType> | undefined> {
  const saver = readingGraphOf(deps).checkpointer;
  if (typeof saver !== "object") return undefined;
  const tuple = await saver.getTuple(runConfig(run.runId, run.tenantId));
  const initial: unknown = tuple?.checkpoint.channel_values[START_CHANNEL];
  // LangGraph boundary: the channel holds the update the run was started with (every field optional)
  return typeof initial === "object" ? (initial ?? undefined) : undefined;
}

/**
 * Continues an execution its instance left mid-step (#265 S30) from its last checkpoint: the
 * steps that finished keep their writes, only the interrupted one runs again — same run id, same
 * record, the same budgets. A tree whose graph had already finished (the instance
 * died before writing the record) is only finished — finished is the graph's end (no task left at
 * its checkpoint), never an empty `next` (#1090): a task whose writes were saved but whose next
 * checkpoint was not is applied and the steps after it run, once.
 */
async function loadPendingMemory<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  run: Parameters<typeof continueRun>[0],
  before: Partial<ExecutionStateType>,
  options: ContinueOptions,
  pass: {
    readonly moving: Parameters<Parameters<typeof continueRun>[3]>[0];
    readonly streaming: Parameters<Parameters<typeof continueRun>[3]>[1];
    readonly record: Parameters<Parameters<typeof continueRun>[3]>[2];
    readonly meter: Parameters<Parameters<typeof continueRun>[3]>[3];
  },
): Promise<void> {
  const contexts = before.contexts ?? DEFAULT_CONTEXT_VALUES;
  const read = await memoryBeforeRun(deps, {
    tenantId: run.tenantId,
    threadId: run.threadId,
    rootExecutionId: run.runId,
    isNewThread: false,
    budgetUsd: pass.meter?.remaining() ?? run.budgetUsd - totalCost(run.spent),
    budgetTokensLeft: pass.meter?.remainingTokens() ?? Number.POSITIVE_INFINITY,
    callbacks: pass.streaming.callbacks,
    record: pass.record,
    sensitive: deps.pii?.contextValuesOf(contexts) ?? [],
    inFrame: inStartFrame(deps, {
      ...options,
      executionId: run.runId,
      threadId: run.threadId,
      start: run.start,
      contexts,
    }),
  });
  await pass.moving.updateState(
    runConfig(run.runId, run.tenantId),
    {
      history: read.history,
      memory: read.memory,
      usage: read.usage,
      startedAt: (deps.clock ?? systemClock).now().toISOString(),
    },
    "__start__",
  );
}

export async function continueAgent<TName extends string>(
  interrupted: InterruptedRun,
  deps: AgentExecutionDeps<TName>,
  options: ContinueOptions = {},
): Promise<AgentExecutionOutput> {
  const snapshot = await readingGraphOf(deps).getState(
    runConfig(interrupted.runId, interrupted.tenantId),
  );
  // LangGraph boundary: a checkpoint's values are the flow's own state
  const read = snapshot.values as Partial<ExecutionStateType>;
  // saved before the hidden start task's writes (#1090): its input is still in the checkpoint's `__start__` channel
  const before = isInitialUnapplied(read)
    ? withInitial(read, await initialOf(deps, interrupted))
    : read;
  if (before.start === undefined || before.start === "" || before.usage === undefined) {
    const error = new NothingToRecoverError({
      message: `execution ${interrupted.runId} stopped before its first checkpoint: nothing to continue`,
    });
    await recordEnd(deps, interrupted, { error, spent: [] });
    throw error;
  }
  const spent = before.usage;
  const run = {
    ...interrupted,
    start: before.start,
    startInput: before.startInput,
    budgetUsd: before.budgetUsd ?? 0,
    budgets: before.budgets,
    deadline: before.contexts?.deadline,
    contexts: before.contexts,
    spent,
  };
  // a trace of its own, linked to the span the lost pass got to (#1611)
  const traceOrigin = withLink(
    options.traceOrigin,
    takeoverLinkOf(before.lastPassTraceparent, options.takeover),
  );
  return continueRun(
    run,
    deps,
    { ...options, traceOrigin },
    async (moving, streaming, record, meter) => {
      if (hasGraphEnded(snapshot)) return before as ExecutionStateType;
      return settledAfterGraph(streaming, async () => {
        // A first pass parked before `runOnce` saved `startedAt: ""`: load thread memory once now.
        if (before.startedAt === "" && before.steps === 0)
          await loadPendingMemory(deps, run, before, options, { moving, streaming, record, meter });
        return drainRun(await moving.stream(null, streaming), record, spent, interrupted.runId);
      });
    },
  );
}
