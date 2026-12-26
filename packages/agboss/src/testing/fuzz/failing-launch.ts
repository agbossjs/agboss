import type { Class } from "../../components/injection.js";
import { StepError } from "../../core/error-families/step-errors.js";
import { EdgeKind, type FlowEdge, type FlowLaunch } from "../../flow/analyse/flow-graph.js";
import { QuorumKind, type ErrorClass, type Quorum } from "../../flow/ast.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { isSkippedBranch, skipCodesOf } from "../../flow/runtime/launch/branch-skip.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { defined } from "../defined.js";
import { fuzzedErrorOf } from "./fuzzed-errors.js";
import { DRIVEN } from "./path-checks.js";

/**
 * How a join is made to fail (#1873): by one branch that throws. Not every throw does it: a child workflow and a real
 * component are given no order, a branch may `skip()` the error, and a quorum goes on without a branch it can spare.
 */

/** The branches of a launch one of which is to throw. */
export interface FailingBranches {
  /** The nodes the fuzzer can have throw. */
  readonly nodes: ReadonlySet<string>;
  /** How many of them are launched; the last throws, so that the join has finished ones to undo, newest first. */
  readonly count: number;
}

/** What the runtime throws for the failure of a driven component's code, the original its cause. */
const STEP_FAILURE: ReadonlyMap<string, ErrorClass> = new Map<string, ErrorClass>([
  [ComponentKind.Action, StepError.Action],
  [ComponentKind.Agent, StepError.Agent],
  [ComponentKind.Router, StepError.Router],
]);

/** The most items a launch whose join fails gets (its last branch throws, two finished before it). */
const BRANCHES_OF_FAILED_JOIN = 3;

/** Whether an `.onError` of one of `classes` catches `thrown`, as the runtime matches it. */
const isCaught = (classes: readonly ErrorClass[], thrown: Error): boolean =>
  isSkippedBranch({ skip: skipCodesOf(classes) }, thrown);

/** Whether a branch of `kind` that throws `error` drops out of the join: its `skip` catches it, or the step failure around it. */
function isDropped(skip: readonly ErrorClass[], kind: string, error: ErrorClass): boolean {
  const thrown = [error, defined(STEP_FAILURE.get(kind))];
  return thrown.some((one) => isCaught(skip, fuzzedErrorOf(one)));
}

/** How many of the branches in `listed` run: a fixed launch has the ones it lists, one per item as few as show the undos. */
function launchedOf(launch: FlowLaunch, listed: readonly string[]): number {
  const { form, maxItems, takeFirst } = launch;
  const most = BRANCHES_OF_FAILED_JOIN;
  if (form === "in-parallel") return Math.min(most, listed.length);
  return listed.length === 0 ? 0 : Math.min(most, maxItems ?? most, takeFirst ?? most);
}

/** Whether `quorum` is out of reach once one of the launch's branches gave no answer, and `error` catches that. */
function isMissedByOne(quorum: Quorum, launch: FlowLaunch, count: number, error: ErrorClass) {
  const all = launch.form === "in-parallel" ? launch.listed.length : count;
  if (quorum.kind !== QuorumKind.Count) return false;
  return quorum.min >= all && isCaught([error], fuzzedErrorOf(StepError.QuorumNotReached));
}

/** The branches that fail the join of `edge`, a `JoinError`, for its error; undefined when none can. */
export function failingBranchesOf(
  graph: RuntimeGraph,
  edge: FlowEdge,
  real: ReadonlySet<Class>,
): FailingBranches | undefined {
  const launch = defined(edge.launch);
  const error = defined(edge.error);
  const { edges } = graph.analysis.graph;
  const join = edges.find((one) => one.kind === EdgeKind.Join && one.launch === launch)?.join;
  // Stryker disable next-line OptionalChaining: every compiled Join edge carries its join metadata
  const quorum = join?.quorum;
  const skipOf = (id: string): readonly ErrorClass[] =>
    launch.branches.find((one) => one.node === id)?.skip ?? [];
  const listed = launch.listed.filter((id) => {
    const { component, declaration } = defined(graph.nodes.get(id));
    const { kind } = declaration;
    if (!DRIVEN.has(kind) || real.has(component)) return false;
    // a quorum counts a skipped branch like every other that gave no answer
    return quorum !== undefined || !isDropped(skipOf(id), kind, error);
  });
  const count = launchedOf(launch, listed);
  if (count === 0) return undefined;
  if (quorum !== undefined && !isMissedByOne(quorum, launch, count, error)) return undefined;
  return { nodes: new Set(listed), count };
}
