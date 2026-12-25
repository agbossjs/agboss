import { joinedSpend } from "../finops/pass-spend.js";
import { readLostSpend } from "../flow/runtime/lost-spend-store.js";
import { keptInTree } from "./lost-spend.js";
import { AGBossError } from "../core/errors.js";
import { ExecutionStatus } from "../app/types.js";
import { CostReport, totalCost } from "../finops/usage.js";
import { finishLine, maskedFinishLine } from "../flow/runtime/history.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { FieldMask } from "../dto/redact.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { hiddenLaterOr, NOT_HIDDEN } from "../pii/hidden-on-failure.js";
import { maskedFinishOutput, storedFieldMask } from "../pii/final-output-mask.js";
import type { TurnOutcome } from "../turns/index.js";
import type { FinishContext } from "./execute.js";
import type { WaitingPause } from "../pause/index.js";
import { isWaiting, pausedLoopsOf, pausedUsageOf } from "./paused.js";
import { unrecordedOf } from "../finops/record-stream.js";
import { openPausesOf, waitingPausesOf } from "./waiting-pauses.js";
import { standingInterruptOf, writtenTurnOf } from "./written-turn.js";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import type { AgentExecutionDeps, AgentExecutionOutput, ExecutionData } from "./types.js";
import { traceUrlFieldOf } from "../tracing/trace-url.js";

/**
 * The Turn of an execution: a finished one's finish line (S8), a paused one waits. The line is
 * written masked by the observability policies (#1321d): once the tree's checkpoints are forgotten
 * it is all a late resume reads, and no raw PII stays in the store.
 */
export async function outcomeOf(
  state: ExecutionStateType,
  usage: readonly UsageRecord[],
  paused: boolean,
  mask?: ObservabilityMask,
  fields?: { readonly graph: Pick<RuntimeGraph, "nodes">; readonly mask: FieldMask },
): Promise<TurnOutcome> {
  const finished = !paused && state.finish !== "";
  // the finish DTO's sensitive fields first (#1301): a token or a mask is all the line keeps of them
  const stored =
    fields === undefined
      ? state.output
      : maskedFinishOutput(fields.graph, state.finish, state.output, fields.mask);
  return {
    replyWith: finished
      ? await hiddenLaterOr(
          () => maskedFinishLine(state.finish, stored, mask),
          () => finishLine(state.finish, NOT_HIDDEN),
        )
      : "",
    status: paused ? "paused" : "answered",
    stopReason: paused ? "waiting for approval" : "",
    route: state.path,
    steps: [],
    costUsd: totalCost(usage),
  };
}

/** The finish and the output of a run that ended at a finish node: none for a paused one. */
export const endOf = (
  state: ExecutionStateType,
  paused: boolean,
): Pick<AgentExecutionOutput, "finish" | "output"> =>
  paused || state.finish === "" ? {} : { finish: state.finish, output: state.output };

/** The visited nodes; a paused execution waits in an agent whose visit has not finished yet. */
const pathOf = (state: ExecutionStateType, pending: readonly WaitingPause[]): readonly string[] => {
  const [first] = pending;
  return first === undefined ? state.path : [...state.path, first.step];
};

/** Where an execution stopped, as its checkpoint and its pauses say. */
interface Stopped {
  readonly usage: readonly UsageRecord[];
  readonly paused: boolean;
  readonly pending: readonly WaitingPause[];
}

/** Where the execution of `tree` stopped: paused inside an agent's loop (its spend so far is there), or not. */
export async function stoppedAt(
  graph: ExecutionGraph,
  pause: Pick<NonNullable<AgentExecutionDeps<string>["pause"]>, "pauses" | "checkpointer">,
  tree: { readonly tenantId: string; readonly runId: string },
  state: ExecutionStateType,
  taken?: ReadonlySet<string>,
): Promise<Stopped> {
  if (!(await isWaiting(graph, tree))) return { usage: state.usage, paused: false, pending: [] };
  const pending = await waitingPausesOf(graph, pause.pauses, tree);
  const isOpen = await openPausesOf(pause.pauses, tree, { taken });
  const loops = await pausedLoopsOf(graph, pause.checkpointer, tree, isOpen);
  return { usage: pausedUsageOf(state.usage, loops), paused: true, pending };
}

/** Where this pass stopped; the paused loops' spend goes to the ledger now, not on resume — every loop's, once. */
async function stoppedState<TName extends string>(
  ctx: FinishContext<TName>,
  state: ExecutionStateType,
): Promise<Stopped> {
  const { pause } = ctx.deps;
  if (pause === undefined) return { usage: state.usage, paused: false, pending: [] };
  const tree = { tenantId: ctx.base.tenantId, runId: ctx.runId };
  const stopped = await stoppedAt(ctx.graph, pause, tree, state, ctx.takenPauseIds);
  if (stopped.paused) await ctx.record(unrecordedOf(stopped.usage, ctx.recorded));
  return stopped;
}

/** Where its request came from (#398 PR 2): a trusted mesh peer's, kept in its contexts. */
const originDataOf = (state: ExecutionStateType): Pick<ExecutionData, "origin"> => {
  const origin = state.contexts.mesh?.trusted?.origin;
  return origin === undefined ? {} : { origin };
};

/** What the execution's state holds of its steps and calls. */
const dataOf = (state: ExecutionStateType): ExecutionData => ({
  scope: state.scope,
  outdatedValues: state.outdatedValues,
  lastError: state.lastError,
  launches: state.launches,
  children: state.children,
  handledErrors: state.handledErrors,
  compensations: state.compensations,
  toolCalls: state.toolCalls,
  retrievals: state.retrievals,
  actionCalls: state.actionCalls,
  a2aCalls: state.a2aCalls,
  ...(Object.keys(state.fileTranscripts).length === 0
    ? {}
    : { fileTranscripts: state.fileTranscripts }),
  steps: state.stepRecords,
  ...originDataOf(state),
});

/**
 * Every graph ends at a finish node, which sets `finish`: a graph that stopped without one and is
 * not waiting did not end (#1090) — it fails, never recorded as answered.
 */
function assertEnded(runId: string, state: ExecutionStateType): void {
  if (state.finish !== "") return;
  throw new AGBossError(
    `execution ${runId} stopped at no finish node and waits for nothing: its graph did not end — a framework bug; the run is failed, not recorded as answered`,
  );
}

/** The last checks before the record of a run that is not paused: it ended, and nothing is above its finish. */
async function assertMayFinish<TName extends string>(
  ctx: FinishContext<TName>,
  state: ExecutionStateType,
): Promise<void> {
  assertEnded(ctx.runId, state);
  // a finish never lands over a durable stop or cancel mark (#1341b): the run ends as that
  const interrupted = await standingInterruptOf(ctx);
  if (interrupted !== undefined) throw interrupted;
  // nor over an effect a child left (#1850)
  await ctx.deps.compensation?.nothingLeft?.(state.compensations);
}

/** The mask the finish line is written through: the workflow's observability, none without PII policies. */
const maskOf = <TName extends string>(ctx: FinishContext<TName>): ObservabilityMask | undefined =>
  ctx.deps.pii?.observability;

/** The ids an execution's output carries. */
type OutputIds = Pick<AgentExecutionOutput, "threadId" | "tenantId" | "runId" | "turnId">;

/** What an output says beside the execution's state. */
interface OutputParts extends Pick<
  AgentExecutionOutput,
  "status" | "budgetUsd" | "pending" | "compacted"
> {
  readonly usage: readonly UsageRecord[];
}

/** An execution's output from its state: a finished one's, or a paused one's with what it waits for. */
export function runOutputOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  ids: OutputIds,
  state: ExecutionStateType,
  { status, budgetUsd, pending, usage, compacted = [] }: OutputParts,
): AgentExecutionOutput {
  const { threadId, tenantId, runId } = ids;
  return {
    ...ids,
    status,
    start: state.start,
    startInput: state.startInput,
    contexts: state.contexts,
    path: pathOf(state, pending),
    budgetUsd,
    cost: CostReport.fromUsage(usage),
    startedVersion: state.startedVersion === "" ? deps.config.version : state.startedVersion,
    data: dataOf(state),
    ...endOf(state, status === ExecutionStatus.Paused),
    pending,
    ...traceUrlFieldOf(deps.tracing, { workflow: deps.config.name, threadId, runId, tenantId }),
    ...(compacted.length === 0 ? {} : { compacted }),
  };
}

/** All the run spent: what its stop `held`, and what no state holds at a rest, or never will, of steps that were stopped (#1872). */
async function spentInAll<TName extends string>(
  ctx: FinishContext<TName>,
  held: readonly UsageRecord[],
): Promise<readonly UsageRecord[]> {
  const run = { tenantId: ctx.base.tenantId, runId: ctx.runId };
  const tree = { tenantId: run.tenantId, rootExecutionId: run.runId };
  const left = ctx.made?.notIn(held) ?? [];
  await keptInTree(ctx.deps, run, left, () => ctx.record([]));
  return joinedSpend(held, [...left, ...(await readLostSpend(ctx.deps, tree))]);
}

/** Writes (or completes) the Turn and shapes the result: finished or paused. */
export async function finishRun<TName extends string>(
  ctx: FinishContext<TName>,
  state: ExecutionStateType,
  existingTurnId?: string,
): Promise<AgentExecutionOutput> {
  const { usage: held, paused, pending } = await stoppedState(ctx, state);
  const usage = await spentInAll(ctx, held);
  if (!paused) await assertMayFinish(ctx, state);
  const fields = { graph: ctx.deps.graph, mask: storedFieldMask(ctx.deps.pii, state) };
  const outcome = await outcomeOf(state, usage, paused, maskOf(ctx), fields);
  const turnId = await writtenTurnOf(ctx, outcome, { existingTurnId, paused });
  const { threadId, tenantId } = ctx.base;
  return runOutputOf(ctx.deps, { threadId, tenantId, runId: ctx.runId, turnId }, state, {
    status: paused ? ExecutionStatus.Paused : ExecutionStatus.Finished,
    budgetUsd: ctx.budgetUsd,
    usage,
    pending,
    ...(ctx.compacted === undefined ? {} : { compacted: ctx.compacted }),
  });
}
