import { LimitError } from "../../core/error-families/limit-errors.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { compensationsOfVisit } from "../compensation.js";
import type { FrameSpec } from "../context/frame.js";
import type { Clock } from "../../infrastructure/clock.js";
import { withCallsCutOff } from "./unknown-calls.js";
import { boundBeforeStep } from "./bound-visit.js";
import type { BoundFailure } from "./compensation/bound-failure.js";
import { withTaken } from "./compensation/held-entries.js";
import type { RuntimeNode } from "./graph-model.js";
import { checkVisit, countsAsStep } from "./limits.js";
import { askedRun, keptScope, type notAsked, withAskedUsage } from "./missing-input-visit.js";
import type { NodeRunner } from "./node-runner.js";
import { spentOf } from "./visit-spent.js";
import { caught } from "./visit-failure.js";
import { failureOf, handledFailure, stoppedAtDispatch } from "./visit-handled.js";
import { reportedWrite } from "./visit-reported.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";
import { inTreeSlot } from "./step-frame.js";
import type { VisitDeps, Succeeded } from "./visit.js";

/**
 * Executes the body and failure-handling paths of a single workflow node visit
 * (`visit.ts`, #1852).
 */
export interface VisitRunContext {
  readonly node: RuntimeNode;
  readonly runner: NodeRunner;
  readonly deps: VisitDeps;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  readonly frame: FrameSpec;
  readonly asked: ReturnType<typeof notAsked>;
  readonly reported: Parameters<typeof spentOf>[1];
  readonly clock: Clock;
  readonly startedAt: Date;
  readonly kept: { readonly startedVersion: string };
  readonly undoables: {
    readonly node: RuntimeNode;
    readonly entries: ExecutionStateType["compensations"];
    readonly frame: FrameSpec;
    readonly startedAt: Date;
  };
  readonly succeededOf: (
    node: RuntimeNode,
    state: ExecutionStateType,
    outcome: ReturnType<typeof spentOf>,
    deps: VisitDeps,
    at: {
      readonly executionId: string;
      readonly now: Date;
      readonly frame: FrameSpec;
      readonly startedAt: Date;
    },
    calendar: { readonly clock: Clock; readonly interruption: AbortSignal | undefined },
  ) => Promise<Succeeded>;
  readonly boundInFrame: <T>(frame: FrameSpec, work: () => Promise<T>) => Promise<T>;
  readonly throwIfClosed: () => void;
}

export async function completedVisit(
  ctx: VisitRunContext,
  limitsChecked: { isDone: boolean },
  onRanAsStep: (ran: boolean) => void,
  stepBound: { current: BoundFailure | undefined },
): Promise<ExecutionStateUpdate> {
  const { node, runner, deps, state, config, frame, asked, reported, clock, startedAt, kept } = ctx;
  const slot = { slots: deps.slots, graph: deps.graph, node, state, config, ...frame };
  const outcome = await inTreeSlot(slot, async () => {
    ctx.throwIfClosed();
    const bound = await boundBeforeStep({ node, state, frame, parts: deps.compensation });
    if (bound !== undefined) {
      stepBound.current = bound;
      throw bound.failure;
    }
    const ran = await checkVisit(state, node, deps.limits, deps.workflow, frame.step.component);
    onRanAsStep(ran);
    limitsChecked.isDone = true;
    const run = { runner, deps, node, state, config, frame, bound: ctx.boundInFrame };
    return withCallsCutOff(deps.compensation, frame, () => askedRun(run, asked));
  });
  const spent = withAskedUsage(spentOf(outcome, reported), asked);
  const at = { executionId: frame.execution.executionId, now: clock.now(), frame, startedAt };
  const done = await ctx.succeededOf(node, asked.state, spent, deps, at, {
    clock,
    interruption: config?.signal,
  });
  await reportedWrite(done, state, { config, frame, deps });
  const after = {
    ...ctx.undoables,
    parts: deps.compensation,
    scope: done.write.scope ?? asked.state.scope,
    endedAt: at.now,
  };
  const compensations = withTaken(
    { taken: outcome.compensations, parts: deps.compensation, frame },
    await compensationsOfVisit(after),
  );
  const visited = {
    ...keptScope(done.update, state, asked.state),
    children: [...reported.children],
    ...compensations,
    ...kept,
  };
  return done.stopped === undefined
    ? visited
    : await stoppedAtDispatch(visited, { state, frame, deps, clock, cause: done.stopped });
}

export async function failedVisit(
  ctx: VisitRunContext,
  thrown: unknown,
  ranAsStep: boolean,
  limitsChecked: boolean,
  bound?: BoundFailure,
): Promise<ExecutionStateUpdate> {
  const { node, deps, state, config, frame, reported, clock, startedAt, kept, undoables } = ctx;
  const error = await failureOf({ node, frame, deps, signal: config?.signal }, thrown);
  const isAgain = bound !== undefined && !bound.isHeldBack;
  const handled = caught(
    deps,
    { frame, node, state, startedAt, endedAt: clock.now() },
    error,
    { ranAsStep: ranAsStep || (isAgain && countsAsStep(state, node)), reported },
    config?.signal,
  );
  const site = {
    ...undoables,
    parts: deps.compensation,
    scope: state.scope,
    endedAt: clock.now(),
    state,
    failure: error,
    isHeldBack: bound?.isHeldBack ?? (!limitsChecked && error instanceof LimitError),
    clock,
    deps,
    reported,
  };
  return { ...(await handledFailure(handled, site)), ...kept };
}
