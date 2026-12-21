import { LimitError } from "../../core/error-families/limit-errors.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { InterruptReason } from "../../app/interrupt-types.js";
import { nodeEventOf } from "../observers/execution-event.js";
import { extractRunContext } from "../../core/run-context.js";
import { formatTraceparent } from "../../tracing/w3c-trace-context.js";
import { runInFrame, type FrameServices, type FrameSpec } from "../context/frame.js";
import { withTaken } from "./compensation/held-entries.js";
import type { RuntimeGraph, RuntimeNode } from "./graph-model.js";
import { handledErrorFrame } from "./handled-error-frame.js";
import { checkVisit, countsAsStep, sidePathAfter, type ExecutionLimits } from "./limits.js";
import { recordsOf, reportingOf, type GraphNode, type NodeRunner } from "./node-runner.js";
import { spentOf } from "./visit-spent.js";
import { compensationsOfVisit } from "../compensation.js";
import type { CompensationParts } from "./compensation/registry.js";
import type { Class } from "../../components/injection.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { StepEntries } from "./step-entries.js";
import type { Milliseconds } from "../../units/index.js";
import { reportOutdating } from "./outdating-report.js";
import type { RuntimeProvenance } from "./provenance.js";
import { startedVersionOf, stepFrameOf, type StepFrameDeps, inTreeSlot } from "./step-frame.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";
import { exitOf, visitWrite, type SpentOutcome, type VisitWrite } from "./visit-write.js";
import { succeededStepsOf, type VisitAt } from "./visit-step.js";
import { caught, visited } from "./visit-failure.js";
import { handledFailure, stoppedAtDispatch } from "./visit-handled.js";
import { itemBoundOf, type FlowEdge } from "../analyse/flow-graph.js";
import { launchEdgeOf, launchFor, nextOfLaunch, type DeadlineSite } from "./launch/launch-exit.js";
import { launchAttemptOf, type Launched } from "./launch/launch-attempt.js";
import { reportTruncation } from "./launch/launch-report.js";
import { readInput } from "./scope.js";
import { askedRun, keptScope, notAsked, withAskedUsage } from "./missing-input-visit.js";
import type { MissingInputAsk } from "./missing-input-pause.js";
import { HeldStepError } from "./hold-errors.js";
import type { TreeSlotRegistry } from "./launch/launch-registry.js";
import { recordLostPasses } from "./lost-pass-records.js";

/**
 * A node's visit (#272 → Runtime): limits checked before it runs (`checkVisit`), the node run,
 * its way out chosen — the router's route, the `switch` case of its value's class, its one next step,
 * or the end at a finish — and its value written to the scope on that edge, outdating what it makes
 * stale (#271: one observer event and trace entry per cascade). A failure goes to the
 * node's most specific `.onError` handler as a plain record in state (it holds after a resume);
 * without one the execution fails with the error as it is.
 */

export interface VisitDeps extends StepFrameDeps {
  readonly limits: ExecutionLimits;
  /** What values are built from (#271). */
  readonly provenance: RuntimeProvenance;
  /** The graph: what a launch dispatches (#273). */
  readonly graph: RuntimeGraph;
  /** The trees' concurrency caps of this pass (#264): every step takes a slot of its tree. */
  readonly slots?: TreeSlotRegistry;
  /** The instance's undo bound and registry (#340); absent = the default bound, no registry. */
  readonly compensation?: CompensationParts | undefined;
  /** Where an undo action comes from (#675: the owed undo of a held-back visit), and the running steps. */
  readonly container: { readonly get: <T>(token: Class<T>) => T };
  readonly stepEntries?: StepEntries | undefined;
  /** The deps of the child workflows a node runs (#1281): where a child's held entry is undone. */
  readonly childDepsOf?: ((workflow: Class) => GraphDeps<string> | undefined) | undefined;
  /** Where a missing required input is asked of a person (#1571); absent: the tree is held at once. */
  readonly missingInput?: MissingInputAsk | undefined;
}

/** A visit that succeeded: its bookkeeping, its way out and what its write did to the scope. */
interface Succeeded {
  readonly update: ExecutionStateUpdate;
  readonly write: VisitWrite;
  readonly launched: Launched | undefined;
  /** The error a launch stopped at its dispatch with, its join's `.onError(…)` taking it. */
  readonly stopped: Error | undefined;
}

/** Where a visit goes on: its launch's branches (or join), else its exit. */
const nextOf = (launched: Launched | undefined, exit: FlowEdge | undefined): string =>
  launched === undefined ? (exit?.to ?? "") : nextOfLaunch(launched.launch, launched.ticket);

async function succeeded(
  node: RuntimeNode,
  state: ExecutionStateType,
  outcome: SpentOutcome,
  deps: VisitDeps,
  at: VisitAt,
  calendar: Pick<DeadlineSite, "clock" | "interruption">,
): Promise<Succeeded> {
  const launch = launchFor(node, outcome);
  const exit = launch === undefined ? exitOf(node, state, outcome, deps) : launchEdgeOf(launch);
  const write = visitWrite(node, state, exit, outcome, deps.provenance);
  const site = {
    state,
    deps,
    ...at,
    calendar: { ...calendar, frame: at.frame, container: deps.container },
  };
  const dispatch = await launchAttemptOf(launch, node, outcome, site, write);
  const launched = dispatch?.launched;
  const next = nextOf(launched, exit);
  const update = {
    ...visited(node, countsAsStep(state, node)),
    ...write.update,
    next,
    ...sidePathAfter(state, node, launched === undefined ? next : undefined),
    ...(launched === undefined ? {} : { launch: launched.ticket }),
    ...dispatch?.stoppedBy,
    ...recordsOf(outcome),
    ...(at.frame.trace === undefined
      ? {}
      : { lastPassTraceparent: formatTraceparent(at.frame.trace) }),
    ...(outcome.fileTranscripts === undefined ? {} : { fileTranscripts: outcome.fileTranscripts }),
    ...(outcome.finish === undefined ? {} : { finish: node.id, output: outcome.finish.output }),
    stepRecords: succeededStepsOf({ ...at, node, state, endedAt: at.now }, outcome),
  };
  return { update, write, launched, stopped: dispatch?.failure };
}

/** Runs the step in its frame, with its span the active OpenTelemetry one when a `tracerProvider` traces (#1611). */
const boundInFrame = <T>(frame: FrameSpec, work: () => Promise<T>): Promise<T> =>
  runInFrame(frame, () =>
    frame.trace === undefined || frame.execution.tracing === undefined
      ? work()
      : frame.execution.tracing.bind(frame.trace, work),
  );

/** The step's frame with the services its code reports through (#280 S43) and its interruption's (#1341b). */
function visitFrameOf(
  site: {
    node: RuntimeNode;
    state: ExecutionStateType;
    config: RunnableConfig | undefined;
    deps: VisitDeps;
    /** The visit as asked of people (#1571): the state the step's code reads its input from. */
    asked: ReturnType<typeof notAsked>;
  },
  services: FrameServices,
) {
  const { node, state, config, deps } = site;
  const base = stepFrameOf(node, state, config, deps);
  return {
    ...base,
    ...handledErrorFrame(state, node),
    services: {
      ...services,
      input: () => readInput(deps.graph, node, site.asked.state).fields,
      // the cleanups of an interrupted step are bounded by `shutdownTimeout` (#1341b)
      ...(deps.compensation?.interruptTimeout === undefined
        ? {}
        : {
            interruptBound: {
              timeout: deps.compensation.interruptTimeout,
              sleep: (delay: number, signal?: AbortSignal) =>
                extractRunContext(config, state.runId).clock.sleep(delay as Milliseconds, signal),
            },
          }),
      // an `onInterrupted` cleanup that threw: told to the observers, the rest still run
      interruptCleanupFailed: (reason: InterruptReason, error: unknown) =>
        deps.observer?.onInterruptCleanupError({
          ...nodeEventOf(base),
          component: base.step.component,
          reason,
          error,
        }) ?? Promise.resolve(),
    },
  };
}

/** What a visit's write outdated and a launch's truncation, told to the observers (#271, #273). */
async function reportedWrite(
  done: Succeeded,
  state: ExecutionStateType,
  at: {
    config: RunnableConfig | undefined;
    frame: ReturnType<typeof visitFrameOf>;
    deps: VisitDeps;
  },
): Promise<void> {
  const { write, launched } = done;
  const { config, frame, deps } = at;
  const outdatedSoFar = [...state.outdatedValues, ...write.outdated];
  await reportOutdating(write.cascades, {
    observer: deps.observer,
    config,
    ...frame,
    outdatedSoFar,
  });
  if (launched === undefined) return;
  const reportSite = { observer: deps.observer, config, frame };
  await reportTruncation(reportSite, launched.ticket, itemBoundOf(launched.launch.launch));
}

/**
 * Wraps a node's runner with the execution's bookkeeping; the runner runs in the step's frame (what
 * an injected `ExecutionContext` reads), closed when it returns (#280 S18).
 */
export function visitNode(node: RuntimeNode, runner: NodeRunner, deps: VisitDeps): GraphNode {
  return async (state, config) => {
    let ranAsStep = false;
    // whether the visit's limits passed (#675): a limit thrown before held it back
    // Stryker disable next-line ObjectLiteral: a flag that is not set reads as false, as the one set to false does
    const limitsChecked = { isDone: false };
    const kept = { startedVersion: startedVersionOf(state, deps.workflow) };
    // what the step's code paid services through `SpendRecorder` (#280 S43), its children (#263)
    const { reported, services } = reportingOf(deps.limits, node, state.path);
    const asked = notAsked(state);
    const frame = visitFrameOf({ node, state, config, deps, asked }, services);
    const { clock } = extractRunContext(config, state.runId);
    // an undoable action, its committer, its undo or a finish (#340): what it writes of them
    const startedAt = clock.now();
    recordLostPasses({ node, nodeId: node.id, config, runId: state.runId, services, deps });
    const undoables = { node, entries: state.compensations, frame, startedAt };
    try {
      const slot = { slots: deps.slots, graph: deps.graph, node, state, config, ...frame };
      // a slot of the tree first (#264), then the limits (#634: every node that can spend)
      const outcome = await inTreeSlot(slot, async () => {
        ranAsStep = await checkVisit(state, node, deps.limits, deps.workflow, frame.step.component);
        limitsChecked.isDone = true;
        // the ask and the step run in the frame's span (#1611); a required field without a value holds before the step (#1458)
        const inFrame = <T>(work: () => Promise<T>): Promise<T> => boundInFrame(frame, work);
        return askedRun({ runner, deps, node, state, config, frame, inFrame }, asked);
      });
      const spent = withAskedUsage(spentOf(outcome, reported), asked);
      const at = { executionId: frame.execution.executionId, now: clock.now(), frame, startedAt };
      const calendar = { clock, interruption: config?.signal };
      const done = await succeeded(node, asked.state, spent, deps, at, calendar);
      const { write } = done;
      await reportedWrite(done, state, { config, frame, deps });
      const scope = write.scope ?? asked.state.scope;
      const after = { ...undoables, parts: deps.compensation, scope, endedAt: at.now };
      const own = await compensationsOfVisit(after);
      const taken = { taken: outcome.compensations, parts: deps.compensation, frame };
      const compensations = withTaken(taken, own);
      const update = keptScope(done.update, state, asked.state);
      const visited = { ...update, children: [...reported.children], ...compensations, ...kept };
      if (done.stopped === undefined) return visited;
      return await stoppedAtDispatch(visited, { state, frame, deps, clock, cause: done.stopped });
    } catch (error) {
      // the runtime did not run the step (#1458): no `.onError`, no retry, no failure record — the pass ends held
      if (error instanceof HeldStepError) throw error;
      const visit = { frame, node, state, startedAt, endedAt: clock.now() };
      const handled = caught(deps, visit, error, { ranAsStep, reported }, config?.signal);
      // #675: a limit thrown before the node ran held the visit back — it ran nothing
      const isHeldBack = !limitsChecked.isDone && error instanceof LimitError;
      const failed = {
        ...undoables,
        parts: deps.compensation,
        scope: state.scope,
        endedAt: clock.now(),
      };
      const site = { ...failed, state, failure: error, isHeldBack, clock, deps, reported };
      return { ...(await handledFailure(handled, site)), ...kept };
    }
  };
}
