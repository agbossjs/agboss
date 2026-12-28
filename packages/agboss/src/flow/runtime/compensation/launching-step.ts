import type { CompensationEntry, EntryLaunch } from "../../compensation.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import type { ExecutionFacts, FrameSpec } from "../../context/frame.js";
import { idempotencyKeyOf } from "../../context/idempotency.js";
import type { RuntimeGraph } from "../graph-model.js";
import { recordOfNode, type ComponentRecords } from "../workflow-keys.js";

/**
 * The steps that launched a child, as the child's undo names them when another execution runs it (#1860): the undo knows its
 * parents up to the root, so what it writes is listed, kept and erased with its tree.
 */

/** The node the last segment of a child's checkpoint namespace names (`a:1|b:2` → `b`). */
export const launchingNodeOf = (namespace: string): string =>
  namespace
    .slice(namespace.lastIndexOf("|") + 1)
    .split(":", 1)
    .join(
      // Stryker disable next-line StringLiteral: split(":", 1) always returns exactly one element so join never inserts a separator
      "",
    );

/** A workflow whose node launched a child: its records and its graph. */
export interface Launcher extends ComponentRecords {
  readonly graph: Pick<RuntimeGraph, "nodes" | "dtos" | "type">;
}

/** The step that made `launch`, in the workflow whose graph and records `own` holds. */
export function launchingStepOf(own: Launcher, launch: EntryLaunch): StepDescriptor {
  const { nodeId, itemIndex } = launch;
  const type = own.graph.nodes.get(nodeId)?.component ?? own.graph.type;
  return Object.freeze({
    component: Object.freeze({ type, ...recordOfNode(own, nodeId) }),
    nodeId,
    visitNumber: launch.visitNumber,
    idempotencyKey: idempotencyKeyOf(launch),
    callId: undefined,
    itemIndex,
    copyNumber: 1,
    toolLoopIteration: undefined,
    validationAttempts: 0,
  });
}

/** The launch a step's frame made: what the entries it takes from its child keep of it. */
export function launchOfFrame({ execution, step }: FrameSpec): EntryLaunch {
  const { nodeId, visitNumber, itemIndex } = step;
  return {
    ...{ executionId: execution.executionId, nodeId, visitNumber },
    ...(itemIndex === undefined ? {} : { itemIndex }),
  };
}

/** One child workflow on the way down from an entry's holder: the workflow that launched it, and its own identity. */
export interface LaunchedLevel {
  readonly launcher: Launcher;
  readonly workflow: ExecutionFacts["workflow"];
}

/** The facts of the child `launch` of `parent` started as `executionId`. */
const childOfStep = (
  parent: ExecutionFacts,
  { launcher, workflow }: LaunchedLevel,
  launch: EntryLaunch,
  executionId: string,
): ExecutionFacts =>
  Object.freeze({
    ...parent,
    executionId,
    workflow,
    parent: { execution: parent, step: launchingStepOf(launcher, launch) },
    itemIndex: launch.itemIndex,
  });

/**
 * The execution that opened `entry`, under its parents down from its `holder`. An entry moved up before its launches were
 * kept is placed right under the holder: the tree is the right one, the levels between are not known.
 */
export function openedExecutionOf(
  holder: ExecutionFacts,
  levels: readonly LaunchedLevel[],
  entry: Pick<CompensationEntry, "executionId" | "launchedBy" | "childPath">,
): ExecutionFacts {
  const { launchedBy = [], childPath = [] } = entry;
  const known = levels.flatMap((level, index) => {
    const launch = launchedBy[index];
    return launch === undefined ? [] : [{ level, launch }];
  });
  const [first] = levels;
  const last = levels.at(-1);
  if (
    first === undefined ||
    // Stryker disable next-line ConditionalExpression: non-empty array has both first and last defined
    last === undefined
  )
    return holder;
  if (known.length < levels.length) {
    const { executionId } = holder;
    const launch = { executionId, nodeId: childPath[0] ?? "", visitNumber: 1 };
    const level = { launcher: first.launcher, workflow: last.workflow };
    return childOfStep(holder, level, launch, entry.executionId);
  }
  return known.reduce<ExecutionFacts>((parent, { level, launch }, index) => {
    const executionId = known[index + 1]?.launch.executionId ?? entry.executionId;
    return childOfStep(parent, level, launch, executionId);
  }, holder);
}
