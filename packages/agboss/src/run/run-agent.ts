import { newRunId } from "./new-run-id.js";
import { usd } from "../units/index.js";
import { systemClock } from "../infrastructure/clock.js";
import { totalCost, type UsageRecord } from "../finops/usage.js";
import { executionGraphOf } from "../flow/runtime/build.js";
import { turnTaskOf } from "./stateless-task.js";
import { startNamed, validStartInput } from "../flow/runtime/start-input.js";
import { RunInputSchema } from "../input.js";
import {
  drainRun,
  failedOutcome,
  outcomeError,
  recordFailure,
  runningOutcome,
  type TurnBase,
} from "./execute.js";
import {
  inStartFrame,
  openExecutionBudgets,
  recorder,
  type ExecutionStart,
  type PassBudgets,
} from "./run-budgets.js";
import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import { streamConfig } from "./stream-config.js";
import { finishRun } from "./finish.js";
import { failedOnThread, openedRecord, type RunWriter } from "./append-on-thread.js";
import { keptAsSpent } from "./queued-turn.js";
import { openThread } from "./thread.js";
import { memoryBeforeRun, type MemoryBeforeRun, type MemoryOfRun } from "./compact-before-run.js";
import type { AgentExecutionOutput, AgentExecutionDeps, AgentExecutionOptions } from "./types.js";
import { executionVersions } from "./versions.js";
import { failureBeforePauseOf } from "../flow/runtime/run-failure.js";
import { newPiiKey } from "../pii/tokens.js";

/**
 * Public entry point: validates the input, opens or continues a thread, opens the execution's
 * budgets (each `maxSpend()` once; one exhausted → `LimitError.Budget` before any record or
 * call), runs the graph within its limits from the given start, records spend into the budgets as
 * it happens and writes a Turn for every outcome — finished, paused or failed.
 */
export function executeAgent<TName extends string>(
  input: unknown,
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions = {},
): Promise<AgentExecutionOutput> {
  return runOnce(input, deps, options);
}

/** `executeAgent` with the budgets the app already opened (and checked) before the execution's start. */
export function runOpenedAgent<TName extends string>(
  input: unknown,
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  opened: PassBudgets,
): Promise<AgentExecutionOutput> {
  return runOnce(input, deps, options, opened);
}

/** What every Turn of the run has: its run, thread, start line, replay and versions. */
const turnBaseOf = <TName extends string>(
  deps: AgentExecutionDeps<TName>,
  run: Pick<TurnBase, "runId" | "threadId" | "tenantId" | "task">,
  options: AgentExecutionOptions,
): TurnBase => ({
  ...run,
  workflow: deps.config.name,
  replayOf: options.replayOf ?? null,
  ...executionVersions(deps),
});

/** When a root execution starts (#401: its history's start), on the application's clock. */
const startedAtOf = <TName extends string>(deps: AgentExecutionDeps<TName>): string =>
  (deps.clock ?? systemClock).now().toISOString();

/** A thread with turns reused by a workflow without memory: its agents read none of them (#1303b, D8). */
async function warnIfStateless<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  subject: { readonly executionId: string; readonly tenantId: string; readonly threadId: string },
): Promise<void> {
  if (deps.memories === undefined || deps.memories.memories.length > 0) return;
  const { threadId, ...logged } = subject;
  const [latest] = await deps.turns.lastTurns(subject.tenantId, threadId, 1);
  if (latest === undefined) return;
  // the run's own record (a queued root's, #1614) is no earlier turn: the one before it is
  if (latest.runId === subject.executionId) {
    const earlier = await deps.turns.lastTurns(subject.tenantId, threadId, 2);
    if (earlier.every((turn) => turn.runId === subject.executionId)) return;
  }
  deps.log?.warn(
    "memory.thread-reuse-without-memory",
    `${deps.config.name} has no memory: this execution reuses a thread with turns, but no agent reads its earlier turns — set memory on the workflow or an agent`,
    logged,
  );
}

/** The thread a request names, which must exist; a workflow without memory is warned about reusing it. */
async function knownThreadOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  request: {
    readonly tenantId: string;
    readonly runId: string;
    readonly requested: string | undefined;
  },
): Promise<{ readonly threadId: string } | undefined> {
  const { tenantId, runId, requested } = request;
  if (requested === undefined) return undefined;
  const known = await openThread(deps, tenantId, requested);
  await warnIfStateless(deps, { executionId: runId, tenantId, threadId: known.threadId });
  return known;
}

/** What the execution may still spend: its total in USD and the tokens its token budgets leave (`Infinity`: none). */
const budgetLeftOf = (meter: { budgetUsd(): number; remainingTokens(): number }) => ({
  budgetUsd: meter.budgetUsd(),
  budgetTokensLeft: meter.remainingTokens(),
});

/** What an earlier try to begin a queued root spent: none for any other run (#1609). */
const earlierSpendOf = (options: AgentExecutionOptions): readonly UsageRecord[] =>
  options.queuedTurn?.earlier ?? [];

/**
 * The compactions due and the thread as its memories show it, before the first step: a CompactionError fails the run here
 * (S132). What a queued root spends in them only its record can hold until the first checkpoint (#1609), and what earlier tries
 * spent is no longer theirs to spend. The usage is the root's so far, earlier tries first.
 */
async function memoryOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  pass: {
    readonly site: ExecutionStart;
    readonly thread: Pick<MemoryBeforeRun, "tenantId" | "threadId" | "isNewThread">;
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
  const read = await memoryBeforeRun(deps, { ...thread, record, ...left, callbacks, inFrame });
  return { ...read, usage: [...earlier, ...read.usage] };
}

async function runOnce<TName extends string>(
  given: unknown,
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  opened?: PassBudgets,
): Promise<AgentExecutionOutput> {
  const { start, input: payload, threadId: requested } = RunInputSchema.parse(given);
  const input = validStartInput(startNamed(deps.graph, start), payload);
  const contexts = options.contexts ?? DEFAULT_CONTEXT_VALUES;
  const { tenantId } = contexts.tenant;
  // a run of its own (a replay, a comparison) keeps its new id first, as `execute` does (#591)
  const runId =
    options.executionId ?? (await newRunId(deps, tenantId, { ...options, threadId: requested }));
  // a thread it continues must exist; a new one is created only once the budgets pass
  const known = await knownThreadOf(deps, { tenantId, runId, requested });
  // before the first step: an exhausted budget rejects the execution — no thread, record or call
  const site = { executionId: runId, threadId: requested, start, contexts };
  const budgets = opened ?? (await openExecutionBudgets(deps, { ...options, ...site }));
  const { threadId } = known ?? (await openThread(deps, tenantId, undefined));
  const spent: UsageRecord[] = [...earlierSpendOf(options)];
  const base = turnBaseOf(
    deps,
    { runId, threadId, tenantId, task: await turnTaskOf(deps, start, input) },
    options,
  );
  const writer: RunWriter = { ...options, runId, isNewThread: known === undefined };
  let turnId = options.queuedTurn?.id;
  let config: ReturnType<typeof streamConfig> | undefined;
  try {
    config = streamConfig(deps, { threadId, tenantId, runId, input }, options);
    const record = recorder(budgets.meter, spent);
    const { meter } = budgets;
    const budgetUsd = meter.budgetUsd();
    const thread = { tenantId, threadId, isNewThread: known === undefined };
    const { callbacks } = config;
    const read = await memoryOf(deps, options, { site, thread, meter, spent, record, callbacks });
    // the record is `running` while the tree moves: what recovery continues (#265 S30)
    const running = { ...base, ...runningOutcome([], usd(0)) };
    turnId = await openedRecord(deps, running, writer, turnId);
    const graph = executionGraphOf(deps, { budgets: meter });
    const { history, memory, usage } = read;
    const kept = { budgetUsd, budgets: budgets.records, history, memory, usage, runId };
    // no application key: the execution's own, kept in its checkpoint for every instance (#334)
    const piiKey = deps.pii?.isInstanceKey === true ? newPiiKey() : null;
    const startedAt = startedAtOf(deps);
    const initial = { start, startInput: input, contexts, piiKey, startedAt, ...kept };
    const state = await drainRun(await graph.stream(initial, config), record, usage);
    const context = { deps, graph, base, runId, budgetUsd, record, recorded: spent };
    const finish = { ...context, callbacks, compacted: read.compacted };
    return await finishRun(finish, state, turnId);
  } catch (error) {
    const cause = outcomeError(error, options.signal, failureBeforePauseOf(config, runId, error));
    throw await failureRecorded(deps, base, cause, { turnId, spent, writer });
  }
}

/**
 * Records a failed run — appended, or its `running` record completed — and returns the error to
 * throw; a tree's record is failed once its undo ended (#340 S7 3), none before its record existed.
 */
function failureRecorded<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  base: TurnBase,
  cause: unknown,
  run: {
    readonly turnId: string | undefined;
    readonly spent: readonly UsageRecord[];
    readonly writer: RunWriter;
  },
): Promise<unknown> {
  const { turnId, spent, writer } = run;
  const unwind = turnId === undefined ? undefined : deps.compensation?.rootUnwind;
  return recordFailure(
    cause,
    (ended) =>
      turnId === undefined
        ? failedOnThread(deps, { ...base, ...failedOutcome(ended, spent) }, writer)
        : deps.turns.complete(turnId, failedOutcome(ended, spent)),
    unwind,
  );
}
