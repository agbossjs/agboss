import { totalCost, type UsageRecord } from "../finops/usage.js";
import { usd } from "../units/index.js";
import { executionGraphOf } from "../flow/runtime/build.js";
import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import { openedRecord, type RunWriter } from "./append-on-thread.js";
import { memoryBeforeRun, type MemoryBeforeRun, type MemoryOfRun } from "./compact-before-run.js";
import { drainRun, runningOutcome, type TurnBase } from "./execute.js";
import { finishRun } from "./finish.js";
import { initialOf, type ForkRun, type forkRunOf } from "./fork-run.js";
import { settledAfterGraph } from "./pass-wait.js";
import { keptAsSpent } from "./queued-turn.js";
import { inStartFrame, recorder, type ExecutionStart, type PassBudgets } from "./run-budgets.js";
import type { streamConfig } from "./stream-config.js";
import type { AgentExecutionDeps, AgentExecutionOptions, AgentExecutionOutput } from "./types.js";

/**
 * Memory preparation and graph-streaming phase for a new agent run (`run-agent.ts`, #1852).
 */

const budgetLeftOf = (meter: { budgetUsd(): number; remainingTokens(): number }) => ({
  budgetUsd: meter.budgetUsd(),
  budgetTokensLeft: meter.remainingTokens(),
});

export const earlierSpendOf = (options: AgentExecutionOptions): readonly UsageRecord[] =>
  options.queuedTurn?.earlier ?? [];

async function memoryOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  pass: {
    /** A fork's thread is new, so what its agents remember is the source's (#1621). */
    readonly fork: ForkRun | undefined;
    readonly site: ExecutionStart;
    readonly thread: Pick<
      MemoryBeforeRun,
      "tenantId" | "threadId" | "rootExecutionId" | "isNewThread"
    >;
    readonly meter: PassBudgets["meter"];
    readonly spent: readonly UsageRecord[];
    readonly record: MemoryBeforeRun["record"];
    readonly callbacks: MemoryBeforeRun["callbacks"];
  },
): Promise<MemoryOfRun & { readonly usage: UsageRecord[] }> {
  const { site, thread, meter, spent, callbacks } = pass;
  const { queuedTurn: queued, signal } = options;
  const earlier = earlierSpendOf(options);
  const spending = { executionId: site.executionId, tenantId: thread.tenantId, spent, signal };
  const record =
    queued === undefined ? pass.record : keptAsSpent(deps, queued.id, spending, pass.record);
  const { budgetUsd, budgetTokensLeft } = budgetLeftOf(meter);
  const left = { budgetUsd: budgetUsd - totalCost(earlier), budgetTokensLeft };
  const inFrame = inStartFrame(deps, { ...options, ...site, threadId: thread.threadId });
  // hidden in what a compaction reads
  const sensitive = deps.pii?.contextValuesOf(site.contexts) ?? [];
  const read =
    pass.fork?.memoryOfRun() ??
    (await memoryBeforeRun(deps, {
      ...thread,
      record,
      ...left,
      callbacks,
      inFrame,
      sensitive,
    }));
  return { ...read, usage: [...earlier, ...read.usage] };
}

export interface StreamNewRunParams {
  readonly config: ReturnType<typeof streamConfig>;
  readonly options: AgentExecutionOptions;
  readonly site: ExecutionStart;
  readonly base: TurnBase;
  readonly runId: string;
  readonly budgets: PassBudgets;
  readonly spent: UsageRecord[];
  readonly writer: RunWriter;
  readonly start: string;
  readonly input: unknown;
  readonly contexts: typeof DEFAULT_CONTEXT_VALUES;
  readonly isNewThread: boolean;
  readonly fork: ReturnType<typeof forkRunOf>;
  readonly setTurnId: (id: string) => void;
  readonly turnId: string | undefined;
}

export async function streamNewRun<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  params: StreamNewRunParams,
): Promise<AgentExecutionOutput> {
  const { config, site, base, runId, budgets, spent } = params;
  const record = recorder(budgets.meter, spent);
  const { meter } = budgets;
  const budgetUsd = meter.budgetUsd();
  const thread = {
    tenantId: base.tenantId,
    threadId: base.threadId,
    rootExecutionId: runId,
    isNewThread: params.isNewThread,
  };
  const { callbacks } = config;
  const read = await memoryOf(deps, params.options, {
    fork: params.fork,
    site,
    thread,
    meter,
    spent,
    record,
    callbacks,
  });
  // the record is `running` while the tree moves: what recovery continues (#265 S30)
  const opened = { ...base, ...runningOutcome([], usd(0)) };
  const turnId = await openedRecord(deps, opened, params.writer, params.turnId);
  params.setTurnId(turnId);
  const graph = executionGraphOf(deps, { budgets: meter });
  const { history, memory, usage } = read;
  const startData = { start: params.start, startInput: params.input, contexts: params.contexts };
  const kept = { budgetUsd, budgets: budgets.records, history, memory, usage, runId };
  const initial = initialOf(deps, { ...startData, ...kept }, params.fork);
  const state = await settledAfterGraph(config, async () =>
    drainRun(await graph.stream(initial, config), record, usage, runId),
  );
  const finished = { deps, graph, base, runId, budgetUsd, record, recorded: spent, callbacks };
  return finishRun({ ...finished, made: meter.made, compacted: read.compacted }, state, turnId);
}
