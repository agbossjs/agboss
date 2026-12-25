import { ExecutionError } from "../core/error-families/run-errors.js";
import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import { executionGraphOf } from "../flow/runtime/build.js";
import { startNamed, validStartInput } from "../flow/runtime/start-input.js";
import { RunInputSchema } from "../input.js";
import type { NewTurn, StatusContext, Turn, TurnStore } from "../turns/index.js";
import { usd } from "../units/index.js";
import { stampStart } from "./build-stamp.js";
import { runningOutcome } from "./execute.js";
import { forkRunOf, initialOf } from "./fork-run.js";
import { newRunId } from "./new-run-id.js";
import type { PassBudgets } from "./run-budgets.js";
import { turnTaskOf } from "./stateless-task.js";
import { streamConfig } from "./stream-config.js";
import { openThread } from "./thread.js";
import type { AgentExecutionDeps, AgentExecutionOptions } from "./types.js";
import { executionVersions } from "./versions.js";

/** Where a run writes its first record: its workflow, its owner, whether it minted the thread, and whether it was stopped. */
interface FirstWrite {
  readonly workflow: string;
  readonly ownerId: string | undefined;
  /** The thread was minted for this run (no caller knows its id, and no owner has it). */
  readonly isNewThread: boolean;
  readonly signal: AbortSignal | undefined;
  readonly start: StatusContext | undefined;
}

/** The run that writes: its id, its caller, and whether it minted its thread. */
export interface RunWriter extends Pick<AgentExecutionOptions, "ownerId" | "signal"> {
  readonly runId: string;
  readonly isNewThread: boolean;
  /** What the first row of its status history says of its start: who asked for a fork, and of what (#1621). */
  readonly start?: StatusContext | undefined;
}

/** The owner the store must find on the thread: a thread the run minted has none. */
const expectedOwnerOf = (writer: Pick<RunWriter, "isNewThread" | "ownerId">): string | undefined =>
  writer.isNewThread ? undefined : writer.ownerId;

/**
 * The first record of a run on its thread (review 0.1.4, C3). Between the run's thread and its `running` record nothing of the
 * run exists for the idle sweep to see — no queue row, no record — so a look in that gap, of any length, removes the thread
 * (or leaves its owner's tombstone) and the write is refused. The thread is made again and the record written once more —
 * but only where the look is the one thing that can have taken it:
 * - the thread of this run's own minting (nobody else holds its id), or its owner's tombstone: a thread that is gone with
 *   an owner or a caller's id might as well be erased, and stays gone (the refusal is the caller's);
 * - never for a run that was stopped meanwhile;
 * - the owner is compared by the store in the write itself (`expected`), so another owner who took the id since is refused and nothing is written.
 * A refusal for any other reason is rethrown as it came.
 */
async function appendedOnThread(
  turns: Pick<TurnStore, "append" | "createThread" | "threadOwner">,
  turn: NewTurn,
  site: FirstWrite,
): Promise<Turn> {
  const ownerId = expectedOwnerOf(site);
  try {
    return await turns.append(turn, site.start, { ownerId });
  } catch (error) {
    const { workflow, isNewThread, signal } = site;
    const { tenantId, threadId } = turn;
    const thread = await turns.threadOwner(workflow, tenantId, threadId);
    const isTombstone = thread?.isSwept === true && thread.owner === ownerId;
    const isMinted = thread === undefined && isNewThread;
    if (signal?.aborted === true || !(isTombstone || isMinted)) throw error;
    const rootExecutionId = turn.runId ?? undefined;
    await turns.createThread({ workflow, tenantId, threadId, ownerId, rootExecutionId });
    return turns.append(turn, site.start, { ownerId });
  }
}

/** A root's `running` record, and the build that starts it named on it: a later build tells from this what wrote its checkpoint (#1465). */
export async function openedRecord<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  turn: NewTurn,
  writer: RunWriter,
  queued?: string,
): Promise<string> {
  const { runId, ownerId, isNewThread, signal, start } = writer;
  // a queued root's record is `running` already (#1614): the run completes it, never appends another — the build that runs it names itself
  if (queued !== undefined) {
    await stampStart(deps.buildStamp, turn.tenantId, runId, deps.lease);
    return queued;
  }
  const site = { workflow: deps.config.name, ownerId, isNewThread, signal, start };
  const { id } = await appendedOnThread(deps.turns, turn, site);
  await stampStart(deps.buildStamp, turn.tenantId, runId, deps.lease);
  return id;
}

/**
 * Writes an unstarted first pass's Turn record and initial checkpoint without running `memoryOf`
 * or entering any node, so a pause arriving before `runOnce` can be continued by `app.unpause`.
 */
export async function parkInitialRun<TName extends string>(
  given: unknown,
  deps: AgentExecutionDeps<TName>,
  options: AgentExecutionOptions,
  opened: PassBudgets,
): Promise<void> {
  const { start, input: payload, threadId: requested } = RunInputSchema.parse(given);
  const fork = forkRunOf(options.configurable);
  const input = validStartInput(startNamed(deps.graph, start), payload);
  const contexts = options.contexts ?? DEFAULT_CONTEXT_VALUES;
  const { tenantId } = contexts.tenant;
  const runId =
    options.executionId ?? (await newRunId(deps, tenantId, { ...options, threadId: requested }));
  const known = requested === undefined ? undefined : await openThread(deps, tenantId, requested);
  const { threadId } = known ?? (await openThread(deps, tenantId, undefined, runId));
  const task = await turnTaskOf(deps, start, input);
  const replayOf = fork === undefined ? (options.replayOf ?? null) : fork.sourceExecutionId;
  const base = {
    runId,
    threadId,
    tenantId,
    workflow: deps.config.name,
    task,
    replayOf,
    ...executionVersions(deps),
  };
  const writer: RunWriter = { ...options, runId, isNewThread: known === undefined };
  const graph = executionGraphOf(deps, { budgets: opened.meter });
  const kept = {
    budgetUsd: opened.meter.budgetUsd(),
    budgets: opened.records,
    history: [],
    memory: {},
    usage: [...(options.queuedTurn?.earlier ?? [])],
    runId,
  };
  const initial = {
    ...initialOf(deps, { start, startInput: input, contexts, ...kept }, fork),
    startedAt: "",
  };
  const config = streamConfig(deps, { threadId, tenantId, runId, input }, options);
  // Checkpoint first so a failure here leaves no orphan `running` Turn; `startedAt: ""` defers memory read to unpause.
  await graph.updateState(config, initial, "__start__");
  await openedRecord(
    deps,
    { ...base, ...runningOutcome([], usd(0)) },
    writer,
    options.queuedTurn?.id,
  );
}

/**
 * The failed record of a run that never wrote its `running` one, on the thread it was made for: the store compares the owner in
 * the write (`expected`), and a thread that went to another owner or is gone keeps nothing of this run — not even its failure.
 */
export async function failedOnThread<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  turn: NewTurn,
  writer: RunWriter,
): Promise<void> {
  try {
    await deps.turns.append(turn, undefined, { ownerId: expectedOwnerOf(writer) });
  } catch (error) {
    if (
      !(error instanceof ExecutionError.ThreadOwnerMismatch) &&
      !(error instanceof ExecutionError.UnknownThread)
    )
      throw error;
  }
}
