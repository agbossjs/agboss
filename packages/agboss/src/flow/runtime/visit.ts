import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { extractRunContext } from "../../core/run-context.js";
import { formatTraceparent } from "../../tracing/w3c-trace-context.js";
import { runInFrame, type FrameServices, type FrameSpec } from "../context/frame.js";
import { isUndoableNode } from "./compensation/held-entries.js";
import type { RuntimeGraph, RuntimeNode } from "./graph-model.js";
import { handledErrorFrame } from "./handled-error-frame.js";
import { interruptServicesOf } from "./interrupt-services.js";
import { countsAsStep, isBudgeted, sidePathAfter, type ExecutionLimits } from "./limits.js";
import { recordsOf, reportingOf, type GraphNode, type NodeRunner } from "./node-runner.js";
import { type SpentOutcome } from "./visit-write.js";
import { boundForLaunch } from "./bound-visit.js";
import type { BoundFailure } from "./compensation/bound-failure.js";
import type { CompensationParts } from "./compensation/registry.js";
import type { Class } from "../../components/injection.js";
import { captureLateWrite, passWaitOf, type LateWriteSource } from "../../run/pass-wait.js";
export type { LateWriteSource };
import type { GraphDeps } from "../../graph/deps.js";
import type { PiiRuntime } from "../../pii/runtime.js";
import type { StepEntries } from "./step-entries.js";
import type { RuntimeProvenance } from "./provenance.js";
import { startedVersionOf, stepFrameOf, type StepFrameDeps } from "./step-frame.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";
import { exitOf, visitWrite, type VisitWrite } from "./visit-write.js";
import { succeededStepsOf, type VisitAt } from "./visit-step.js";
import { visited } from "./visit-failure.js";
import { completedVisit, failedVisit } from "./visit-execute.js";
import type { FlowEdge } from "../analyse/flow-graph.js";
import { launchEdgeOf, launchFor, nextOfLaunch, type DeadlineSite } from "./launch/launch-exit.js";
import { launchAttemptOf, type Launched } from "./launch/launch-attempt.js";
import { readInput } from "./scope.js";
import { notAsked } from "./missing-input-visit.js";
import type { MissingInputAsk } from "./missing-input-pause.js";
import type { TreeSlotRegistry } from "./launch/launch-registry.js";
import { recordLostPasses } from "./lost-pass-records.js";
import { stoppedFailureOf } from "./carried-spend.js";

/**
 * A node's visit (#272 → Runtime): limits checked before it runs (`checkVisit`), the node run,
 * its way out chosen — the router's route, the `switch` case of its value's class, its one next step,
 * or the end at a finish — and its value written to the scope on that edge, outdating what it makes
 * stale (#271: one observer event and trace entry per cascade). A failure goes to the
 * node's most specific `.onError` handler as a plain record in state (it holds after a resume);
 * without one the execution fails with the error as it is.
 */

/** Compiled graph and checkpointer used to persist a late step's write after abort (#1852). */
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
  /** The workflow's PII runtime (#1713): what an undo's DecisionModel / Embeddings read through. */
  readonly pii?: PiiRuntime | undefined;
  /** Graph and saver for persisting late writes once a pass's signal aborts (#1852). */
  readonly lateWrite?: LateWriteSource | undefined;
}

/** A visit that succeeded: its bookkeeping, its way out and what its write did to the scope. */
export interface Succeeded {
  readonly update: ExecutionStateUpdate;
  readonly write: VisitWrite;
  readonly launched: Launched | undefined;
  /** The error a launch stopped at its dispatch with, its join's `.onError(…)` taking it. */
  readonly stopped: Error | undefined;
}

/** Where a visit goes on: its launch's branches (or join), else its exit. */
const nextOf = (launched: Launched | undefined, exit: FlowEdge | undefined): string =>
  launched === undefined ? (exit?.to ?? "") : nextOfLaunch(launched.launch, launched.ticket);

const visitExtrasOf = (node: RuntimeNode, outcome: SpentOutcome, at: VisitAt) => ({
  ...(at.frame.trace === undefined
    ? {}
    : { lastPassTraceparent: formatTraceparent(at.frame.trace) }),
  ...(outcome.fileTranscripts === undefined ? {} : { fileTranscripts: outcome.fileTranscripts }),
  ...(outcome.unsettledCalls === undefined || outcome.unsettledCalls.length === 0
    ? {}
    : { unsettledCalls: [...outcome.unsettledCalls] }),
  ...(outcome.finish === undefined ? {} : { finish: node.id, output: outcome.finish.output }),
});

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
  const bound = await boundForLaunch(
    launch !== undefined,
    { node, state, frame: at.frame, parts: deps.compensation },
    outcome.compensations,
  );
  const site = {
    state,
    deps,
    ...at,
    bound,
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
    ...visitExtrasOf(node, outcome, at),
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
  const context = extractRunContext(config, state.runId);
  const { clock } = context;
  const run = context.run as (typeof context)["run"] | undefined;
  const executionSignal = run?.executionSignal ?? run?.signal;
  return {
    ...base,
    ...handledErrorFrame(state, node),
    hold: {},
    services: {
      ...services,
      input: () => readInput(deps.graph, node, site.asked.state).fields,
      // execution-level signal outranks a dropped branch inside local and remote child workflows (#1341)
      ...(executionSignal === undefined ? {} : { executionSignal }),
      // the cleanups of an interrupted step: bounded, their failures told (#1341b)
      ...interruptServicesOf(base, {
        timeout: deps.compensation?.interruptTimeout,
        sleep: (delay, signal) => clock.sleep(delay, signal),
        now: () => clock.monotonicNow(),
        observer: deps.observer,
      }),
    },
  };
}

async function executedVisit(
  node: RuntimeNode,
  runner: NodeRunner,
  deps: VisitDeps,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
): Promise<ExecutionStateUpdate> {
  const passWait = passWaitOf(config);
  const keep = (u: ExecutionStateUpdate) => captureLateWrite(config, deps.lateWrite, node.id, u);
  const throwIfClosed = () => {
    if (passWait?.isClosing === true) throw passWait.closedError();
  };
  throwIfClosed();
  // Stryker disable next-line ObjectLiteral: undefined is falsy like false in ranAsStep ? 1 : 0 and ranAsStep || ...
  const ran = { isStep: false };
  // Stryker disable next-line ObjectLiteral: a flag that is not set reads as false, as the one set to false does
  const stepBound: { current: BoundFailure | undefined } = { current: undefined };
  // Stryker disable next-line ObjectLiteral: !undefined is true like !false when checking !limitsChecked
  const limitsChecked = { isDone: false };
  const kept = { startedVersion: startedVersionOf(state, deps.workflow) };
  const isHeld = isBudgeted(state, node);
  const { reported, services } = reportingOf(deps.limits, node, state.path, config, isHeld);
  const asked = notAsked(state);
  const frame = visitFrameOf({ node, state, config, deps, asked }, services);
  const { clock } = extractRunContext(config, state.runId);
  const startedAt = clock.now();
  recordLostPasses({ node, nodeId: node.id, config, runId: state.runId, services, deps });
  const undoables = { node, entries: state.compensations, frame, startedAt };
  const leave = deps.stepEntries?.visits.enter(frame, { isUndoable: isUndoableNode(node) });
  const ctx = {
    ...{ node, runner, deps, state, config, frame, asked, reported },
    ...{ clock, startedAt, kept, undoables, succeededOf: succeeded, boundInFrame, throwIfClosed },
  };
  try {
    return keep(
      await completedVisit(
        ctx,
        limitsChecked,
        (isStep) => {
          ran.isStep = isStep;
        },
        stepBound,
      ),
    );
  } catch (thrown) {
    const error = stoppedFailureOf(thrown, frame, config, deps.limits.budgets);
    return keep(await failedVisit(ctx, error, ran.isStep, limitsChecked.isDone, stepBound.current));
  } finally {
    leave?.();
  }
}

/** Wraps a node's runner with the execution's bookkeeping and late-write capture (#1852). */
export const visitNode =
  (node: RuntimeNode, runner: NodeRunner, deps: VisitDeps): GraphNode =>
  (state, config) =>
    executedVisit(node, runner, deps, state, config);
