import { recordEnd } from "./ended-record.js";
import { newRunId } from "./new-run-id.js";
import type { UsageRecord } from "../finops/usage.js";
import { turnTaskOf } from "./stateless-task.js";
import { startNamed, validStartInput } from "../flow/runtime/start-input.js";
import { RunInputSchema } from "../input.js";
import { failedOutcome, outcomeError, recordFailure, type TurnBase } from "./execute.js";
import { openExecutionBudgets, type PassBudgets } from "./run-budgets.js";
import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import { streamConfig } from "./stream-config.js";
import { failedOnThread, type RunWriter } from "./append-on-thread.js";
import { openThread } from "./thread.js";
import type { AgentExecutionOutput, AgentExecutionDeps, AgentExecutionOptions } from "./types.js";
import { executionVersions } from "./versions.js";
import { failureBeforePauseOf } from "../flow/runtime/run-failure.js";
import { forkRunOf } from "./fork-run.js";
import { earlierSpendOf, streamNewRun } from "./run-agent-stream.js";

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

async function runOnce<TName extends string>(
  given: unknown,
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  opened?: PassBudgets,
): Promise<AgentExecutionOutput> {
  const { start: startName, input: payload, threadId: requested } = RunInputSchema.parse(given);
  const fork = forkRunOf(options.configurable);
  const input = validStartInput(startNamed(deps.graph, startName), payload);
  const contexts = options.contexts ?? DEFAULT_CONTEXT_VALUES;
  const { tenantId } = contexts.tenant;
  const runId =
    options.executionId ?? (await newRunId(deps, tenantId, { ...options, threadId: requested }));
  const known = await knownThreadOf(deps, { tenantId, runId, requested });
  const site = { executionId: runId, threadId: requested, start: startName, contexts };
  const budgets = opened ?? (await openExecutionBudgets(deps, { ...options, ...site }));
  const { threadId } = known ?? (await openThread(deps, tenantId, undefined, runId));
  const spent: UsageRecord[] = [...earlierSpendOf(options)];
  const base = turnBaseOf(
    deps,
    { runId, threadId, tenantId, task: await turnTaskOf(deps, startName, input) },
    fork === undefined ? options : { ...options, replayOf: fork.sourceExecutionId },
  );
  const isNewThread = known === undefined;
  const writer: RunWriter = { ...options, runId, isNewThread };
  let turnId = options.queuedTurn?.id;
  let config: ReturnType<typeof streamConfig> | undefined;
  try {
    config = streamConfig(deps, { threadId, tenantId, runId, input }, options);
    const setTurnId = (id: string) => {
      turnId = id;
    };
    const start = { start: startName, input, contexts, isNewThread, fork };
    const run = { config, options, site, base, runId, budgets, spent, writer, setTurnId, turnId };
    return await streamNewRun(deps, { ...run, ...start });
  } catch (error) {
    const cause = outcomeError(error, options.signal, failureBeforePauseOf(config, runId, error));
    throw await failureRecorded(deps, base, cause, { runId, turnId, spent, writer });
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
    readonly runId: string;
    readonly turnId: string | undefined;
    readonly spent: readonly UsageRecord[];
    readonly writer: RunWriter;
  },
): Promise<unknown> {
  const { runId, turnId, spent, writer } = run;
  const unwind = turnId === undefined ? undefined : deps.compensation?.rootUnwind;
  return recordFailure(
    cause,
    (ended) =>
      turnId === undefined
        ? failedOnThread(deps, { ...base, ...failedOutcome(ended, spent) }, writer)
        : recordEnd(deps, { runId, turnId }, { error: ended, spent }),
    unwind,
  );
}
