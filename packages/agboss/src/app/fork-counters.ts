import { CompensationStatus } from "../flow/compensation.js";
import { errorHandlerOf, type RuntimeNode } from "../flow/runtime/graph-model.js";
import type { HandledErrorRecord } from "../flow/runtime/child-records.js";
import { isStepKind, type SidePathRecord } from "../flow/runtime/limits.js";
import type { RuntimeLaunch } from "../flow/runtime/launch/runtime-launch.js";
import { LimitError } from "../core/error-families/limit-errors.js";
import type { ErrorRecord } from "../core/error-record.js";
import { bareRecordOf, ComponentKind, type ComponentRecord } from "../flow/runtime/records.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ForkGraph, ForkSource } from "./fork-types.js";

/**
 * The counters of a source right before a visit (#1621 §3), found by walking its steps with the rules the runtime counts by
 * (`flow/runtime/limits.ts`, `launch/join-node.ts`): what counts as a step, one visit for a whole launch, and the side path a
 * handled failure starts and each of its visits carries on.
 */

/** What the runtime's own channels hold between two visits of the main path. */
export interface ForkCounters {
  readonly visits: Readonly<Record<string, number>>;
  readonly steps: number;
  readonly lastError: ErrorRecord | null;
  readonly sidePath: SidePathRecord | null;
  readonly handledErrors: readonly HandledErrorRecord[];
}

/** The node a step ran: a copy of a repeated branch (`critic-agent#2`) is a run of its node. */
export const nodeOfStep = (graph: ForkGraph, nodeId: string): string => {
  const copy = nodeId.lastIndexOf("#");
  return copy > 0 && !graph.nodes.has(nodeId) ? nodeId.slice(0, copy) : nodeId;
};

/** A step that launched branches: its launch, and the branches' steps that follow it. */
interface Launched {
  readonly launch: RuntimeLaunch;
  readonly branches: readonly ExecutionStepRecord[];
}

/** One step of the main path, with the launch it made and the node the source went to after it. */
interface MainStep {
  readonly step: ExecutionStepRecord;
  readonly launched: Launched | undefined;
  readonly next: string | undefined;
}

const isLaunching = ({ decision }: ExecutionStepRecord, launch: RuntimeLaunch): boolean =>
  launch.variant === undefined
    ? decision?.startsWith("route:") !== true
    : decision === `variant:${launch.variant}`;

/** The nodes a launch made a visit of, whether or not a branch of them got to run: the routes chosen, the item's, the listed. */
function launchedNodesOf(
  { decision }: ExecutionStepRecord,
  { launch, branches }: Launched,
): ReadonlySet<string> {
  if (decision?.startsWith("launch:") === true)
    return new Set(decision.slice("launch:".length).split(","));
  if (launch.launch.items !== undefined && branches.length === 0) return new Set();
  return new Set(launch.launch.branches.map((one) => one.node));
}

/** The steps of the main path among `done`, each with the steps of the branches it launched; `entered` follows the last. */
function mainStepsOf(
  done: readonly ExecutionStepRecord[],
  graph: ForkGraph,
  entered: string | undefined,
): readonly MainStep[] {
  const isBranch = (one: ExecutionStepRecord): boolean =>
    graph.branchNodes.has(nodeOfStep(graph, one.step.nodeId));
  const starts = [...done.entries()].filter(([, one]) => !isBranch(one));
  return starts.map(([at, step], place) => {
    const [end, following] = starts[place + 1] ?? [];
    const launch = graph.launches.find(
      (one) => one.launch.launcher === step.step.nodeId && isLaunching(step, one),
    );
    return {
      step,
      launched:
        launch === undefined || step.error !== undefined
          ? undefined
          : { launch, branches: done.slice(at + 1, end) },
      next: following === undefined ? entered : following.step.nodeId,
    };
  });
}

/** Whether a launch went on as its declaration says: to its join's way on, or a winning group's. */
const isJoined = ({ join, groups }: RuntimeLaunch, next: string | undefined): boolean =>
  next === join.to || groups.some(({ edge }) => edge.to === next);

/** A failure an `.onError` took: what failed, where, and the node it led to. */
interface Taken {
  readonly error: ErrorRecord;
  readonly at: string;
  readonly to: string;
  /** Whether a launch failed as a whole: its side path starts anew, whatever path the launching step was on. */
  readonly isJoin: boolean;
}

interface HandledFailure {
  readonly by: Taken;
  readonly handled: HandledErrorRecord;
}

/** The failure of a branch that failed the launch: the first in the launch's order whose handler is the node entered next. */
function failedBranchOf({ launch, branches }: Launched, next: string): Taken | undefined {
  const errors = { errors: launch.joinErrors };
  const [first] = branches
    .filter((one) => one.error !== undefined && errorHandlerOf(errors, one.error)?.to === next)
    .sort(
      ({ step: left }, { step: right }) =>
        (left.itemIndex ?? left.copyNumber) - (right.itemIndex ?? right.copyNumber),
    );
  return first?.error === undefined
    ? undefined
    : { error: first.error, at: first.step.component.name, to: next, isJoin: true };
}

/** What failed at a main step and was taken; `"unknown"` for a launch that failed with an error no step of it has. */
function takenAt(
  { step, launched, next }: MainStep,
  graph: ForkGraph,
): Taken | "unknown" | undefined {
  const { nodeId } = step.step;
  if (step.error !== undefined) {
    // Stryker disable next-line ArrayDeclaration: equivalent: rankedOf ignores entries without an error property
    const to = errorHandlerOf(graph.nodes.get(nodeId)?.exits ?? { errors: [] }, step.error)?.to;
    return to === undefined ? undefined : { error: step.error, at: nodeId, to, isJoin: false };
  }
  if (launched === undefined || next === undefined || isJoined(launched.launch, next))
    return undefined;
  return failedBranchOf(launched, next) ?? "unknown";
}

/**
 * How many of the source's first steps the state is known after: all, or those up to the launch that failed with an error
 * the record does not have (a quorum not reached, a list over its `maxItems`): what its side path reacts to is lost.
 */
export function knownStepsOf(source: ForkSource, graph: ForkGraph, entered?: string): number {
  const lost = mainStepsOf(source.steps, graph, entered).find(
    (one) => takenAt(one, graph) === "unknown",
  );
  return lost === undefined ? source.steps.length : source.steps.indexOf(lost.step);
}

const START: ForkCounters = {
  visits: {},
  steps: 0,
  lastError: null,
  sidePath: null,
  handledErrors: [],
};

const plusOne = (visits: Readonly<Record<string, number>>, nodeId: string) => ({
  ...visits,
  [nodeId]: (visits[nodeId] ?? 0) + 1,
});

/** The limits only the check before a visit throws at a step of its own: the visit was refused and ran nothing. */
const REFUSED_BEFORE = new Set<string>([LimitError.Steps.code, LimitError.Visits.code]);

/**
 * Whether the visit got to run. One an exhausted budget failed counts as run: the record does not say whether the budget was
 * out before it or by its own calls, and a fork must not get a step more than its source had.
 */
const hasRun = ({ error }: ExecutionStepRecord): boolean =>
  error === undefined || !REFUSED_BEFORE.has(error.code);

/** Whether a visit counts in `maxSteps`: not the action of a side path that took a limit, nor an undo it owed. */
function isCounted(
  node: RuntimeNode | undefined,
  { sidePath }: ForkCounters,
  undone: ReadonlySet<string>,
): boolean {
  if (node === undefined || !isStepKind(node)) return false;
  if (node.kind !== ComponentKind.Action || sidePath?.next !== node.id) return true;
  return !sidePath.isAfterLimit && !undone.has(node.id);
}

/** The side path after a main step: the one its failure starts, else the one it was on, as far as its next node. */
function sidePathAfter(
  counters: ForkCounters,
  { step, launched, next }: MainStep,
  taken: HandledFailure | undefined,
): SidePathRecord | null {
  const { sidePath } = counters;
  const on = sidePath?.next === step.step.nodeId ? sidePath : undefined;
  if (taken !== undefined) {
    const { by, handled } = taken;
    const isLimit = by.error.lineage.includes(LimitError.code);
    const isAfterLimit = isLimit || (!by.isJoin && on?.isAfterLimit === true);
    return { next: by.to, isAfterLimit, owed: [], handled };
  }
  return on === undefined || next === undefined || launched !== undefined ? null : { ...on, next };
}

/** What a walk reads beside its steps. */
interface Walk {
  readonly graph: ForkGraph;
  /** The actions that undid a step of the source. */
  readonly undone: ReadonlySet<string>;
  readonly componentOf: (nodeId: string) => ComponentRecord;
}

/** How many of a launch's branches ran as a step: each does, though the launch is one visit. */
const branchStepsOf = (graph: ForkGraph, branches: readonly ExecutionStepRecord[]): number =>
  branches.filter((one) => {
    const node = graph.nodes.get(nodeOfStep(graph, one.step.nodeId));
    return node !== undefined && isStepKind(node) && hasRun(one);
  }).length;

/** The failure taken at a main step, with its record of who handled it. */
function handledAt(main: MainStep, { graph, componentOf }: Walk): HandledFailure | undefined {
  const by = takenAt(main, graph);
  if (by === undefined || by === "unknown") return undefined;
  return { by, handled: { error: by.error, at: componentOf(by.at), by: componentOf(by.to) } };
}

/** The counters after one more step of the main path. */
function countersWith(counters: ForkCounters, main: MainStep, walk: Walk): ForkCounters {
  const { step, launched } = main;
  const { graph, undone } = walk;
  const { nodeId } = step.step;
  const taken = handledAt(main, walk);
  const isStep = hasRun(step) && isCounted(graph.nodes.get(nodeId), counters, undone);
  const launchedNodes = launched === undefined ? [] : [...launchedNodesOf(step, launched)];
  return {
    visits: launchedNodes.reduce(plusOne, plusOne(counters.visits, nodeId)),
    steps: counters.steps + (isStep ? 1 : 0) + branchStepsOf(graph, launched?.branches ?? []),
    lastError: taken?.by.error ?? counters.lastError,
    sidePath: sidePathAfter(counters, main, taken),
    handledErrors:
      taken === undefined ? counters.handledErrors : [...counters.handledErrors, taken.handled],
  };
}

/** The counters once the first steps `done` of the source ended and it went on to `entered`. */
export function countersAfter(
  source: ForkSource,
  done: readonly ExecutionStepRecord[],
  graph: ForkGraph,
  entered: string,
): ForkCounters {
  const componentOf = (nodeId: string): ComponentRecord =>
    source.steps.find(({ step }) => step.component.name === nodeId)?.step.component ??
    bareRecordOf(nodeId, graph.nodes.get(nodeId)?.kind ?? ComponentKind.Agent);
  const undone = new Set(
    source.compensations
      .filter(({ status }) => status !== CompensationStatus.Skipped)
      .map((one) => one.compensator.name),
  );
  const walk = { graph, undone, componentOf };
  return mainStepsOf(done, graph, entered).reduce<ForkCounters>(
    (counters, main) => countersWith(counters, main, walk),
    START,
  );
}
