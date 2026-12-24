import { AGBossError } from "../core/errors.js";
import { ExecutionLeaseLostError } from "../app/lease-lost.js";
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
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { TurnOutcome } from "../turns/index.js";
import type { FinishContext } from "./execute.js";
import type { WaitingPause } from "../pause/index.js";
import { isWaiting, pausedLoopsOf, pausedUsageOf } from "./paused.js";
import { unrecordedOf } from "../finops/record-stream.js";
import { openPausesOf, waitingPausesOf } from "./waiting-pauses.js";
import type { AgentExecutionOutput, ExecutionData } from "./types.js";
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

const traceUrlOf = <TName extends string>(ctx: FinishContext<TName>): { traceUrl?: string } =>
  traceUrlFieldOf(ctx.deps.tracing, {
    workflow: ctx.deps.config.name,
    threadId: ctx.base.threadId,
    runId: ctx.runId,
    tenantId: ctx.base.tenantId,
  });

/** Where the execution stopped: paused inside an agent's loop (its spend so far is there), or not. */
async function stoppedState<TName extends string>(
  ctx: FinishContext<TName>,
  state: ExecutionStateType,
): Promise<{
  readonly usage: readonly UsageRecord[];
  readonly paused: boolean;
  readonly pending: readonly WaitingPause[];
}> {
  const pause = ctx.deps.pause;
  if (
    pause === undefined ||
    !(await isWaiting(ctx.graph, { runId: ctx.runId, tenantId: ctx.base.tenantId }))
  ) {
    return { usage: state.usage, paused: false, pending: [] };
  }
  const tree = { tenantId: ctx.base.tenantId, runId: ctx.runId };
  const pending = await waitingPausesOf(ctx.graph, pause.pauses, tree);
  const isOpen = await openPausesOf(pause.pauses, tree, { taken: ctx.takenPauseIds });
  const loops = await pausedLoopsOf(ctx.graph, pause.checkpointer, tree, isOpen);
  const usage = pausedUsageOf(state.usage, loops);
  // the paused loops' spend goes to the ledger now, not on resume — every loop's, once
  await ctx.record(unrecordedOf(usage, ctx.recorded));
  return { usage, paused: true, pending };
}

/** Where its request came from (#398 PR 2): a trusted mesh peer's, kept in its contexts. */
const originDataOf = (state: ExecutionStateType): Pick<ExecutionData, "origin"> => {
  const origin = state.contexts.mesh?.trusted?.origin;
  return origin === undefined ? {} : { origin };
};

/**
 * Every graph ends at a finish node, which sets `finish`: a graph that stopped without one and is
 * not waiting did not end (#1090) — it fails, never recorded as answered.
 */
function assertEnded(runId: string, state: ExecutionStateType, paused: boolean): void {
  if (paused || state.finish !== "") return;
  throw new AGBossError(
    `execution ${runId} stopped at no finish node and waits for nothing: its graph did not end — a framework bug; the run is failed, not recorded as answered`,
  );
}

/** The mask the finish line is written through: the workflow's observability, none without PII policies. */
const maskOf = <TName extends string>(ctx: FinishContext<TName>): ObservabilityMask | undefined =>
  ctx.deps.pii?.observability;

/**
 * Why a finish was refused: the stop or cancel that stands. One that cannot be read, or is gone since, is
 * a hand-over, never a failure: a failure would undo what a stop leaves as it is (#1152).
 */
async function refusedFinishOf<TName extends string>(ctx: FinishContext<TName>): Promise<Error> {
  const handedOver = (cause: unknown) =>
    new ExecutionLeaseLostError({ rootExecutionId: ctx.runId, cause });
  try {
    return (
      (await ctx.deps.compensation?.interrupted?.()) ??
      handedOver(
        new AGBossError(
          `execution ${ctx.runId} is being stopped or cancelled: its finish is not recorded over the request`,
        ),
      )
    );
  } catch (error) {
    return handedOver(error);
  }
}

/**
 * The Turn written: a new one, a paused one completed, or a finish written only while no stop or
 * cancel is under way (#1341b) — the look before it is not
 * enough — a remote `app.cancel` may mark the tree between that look and this write —, so the write
 * reads the mark's history row in its own transaction and refuses over it; the run then ends as
 * that mark, never `answered` beside a cancel that answered `cancelled: true`.
 */
async function writtenTurnOf<TName extends string>(
  ctx: FinishContext<TName>,
  outcome: TurnOutcome,
  turn: { readonly existingTurnId: string | undefined; readonly paused: boolean },
): Promise<string> {
  const { existingTurnId: turnId, paused } = turn;
  if (turnId === undefined) return (await ctx.deps.turns.append({ ...ctx.base, ...outcome })).id;
  if (paused) return restedTurnOf(ctx, turnId, outcome);
  if (await ctx.deps.turns.completeUnlessInterrupted(turnId, outcome)) return turnId;
  throw await refusedFinishOf(ctx);
}

const AT_REST_OVER = [
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
  ExecutionRecordStatus.Running,
];

/**
 * The rest of a run, written only over a record that is still at work (#1152): a holder that came late — its lease ran out, the
 * tree was ended by another — hands over, and never sets an ended tree back to `paused`. `running` is asked for twice: an answer
 * recorded elsewhere may move a `paused` record to `running` between the two questions.
 */
async function restedTurnOf<TName extends string>(
  ctx: FinishContext<TName>,
  turnId: string,
  outcome: TurnOutcome,
): Promise<string> {
  ctx.deps.lease?.assertHeld();
  for (const status of AT_REST_OVER)
    if (await ctx.deps.turns.completeIfStatus(turnId, status, outcome)) return turnId;
  throw new ExecutionLeaseLostError({
    rootExecutionId: ctx.runId,
    cause: new AGBossError(
      `execution ${ctx.runId} ended meanwhile: its pause is not recorded over its end`,
    ),
  });
}

/** The look before the write; one that fails is no answer, and the write itself refuses over a mark. */
const standingInterruptOf = async <TName extends string>(
  ctx: FinishContext<TName>,
): Promise<Error | undefined> => {
  try {
    return await ctx.deps.compensation?.interrupted?.();
  } catch {
    return undefined;
  }
};

/** Writes (or completes) the Turn and shapes the result: finished or paused. */
export async function finishRun<TName extends string>(
  ctx: FinishContext<TName>,
  state: ExecutionStateType,
  existingTurnId?: string,
): Promise<AgentExecutionOutput> {
  const { usage, paused, pending } = await stoppedState(ctx, state);
  assertEnded(ctx.runId, state, paused);
  // a finish never lands over a durable stop or cancel mark (#1341b): the run ends as that
  const interrupted = paused ? undefined : await standingInterruptOf(ctx);
  if (interrupted !== undefined) throw interrupted;
  const fields = { graph: ctx.deps.graph, mask: storedFieldMask(ctx.deps.pii, state) };
  const outcome = await outcomeOf(state, usage, paused, maskOf(ctx), fields);
  const turnId = await writtenTurnOf(ctx, outcome, { existingTurnId, paused });
  return {
    status: paused ? ExecutionStatus.Paused : ExecutionStatus.Finished,
    start: state.start,
    startInput: state.startInput,
    contexts: state.contexts,
    path: pathOf(state, pending),
    budgetUsd: ctx.budgetUsd,
    cost: CostReport.fromUsage(usage),
    threadId: ctx.base.threadId,
    tenantId: ctx.base.tenantId,
    turnId,
    runId: ctx.runId,
    startedVersion: state.startedVersion === "" ? ctx.deps.config.version : state.startedVersion,
    data: {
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
    },
    ...endOf(state, paused),
    pending,
    ...traceUrlOf(ctx),
    ...((ctx.compacted ?? []).length === 0 ? {} : { compacted: ctx.compacted }),
  };
}
