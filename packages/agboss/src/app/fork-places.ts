import type { ChildExecutionRecord } from "../flow/runtime/child-records.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { ForkGraph } from "./fork-types.js";
import { isMainPath, targetText } from "./fork-visits.js";

/**
 * Where on the main path a fork skips something of its source (#1621): in a step of its own, in a branch the step launched, or
 * in a child execution below it. What the record cannot place counts for every launch before the step.
 */

/** A visit of a node of the record's own workflow. */
export interface Visit {
  readonly nodeId: string;
  readonly visitNumber: number;
}

type Record = Pick<ExecutionHistoryRecord, "steps">;

/** Whether a step ran others beside or below the main path, of which the record may not say where. */
const isLaunch = (graph: ForkGraph, { step, decision }: ExecutionStepRecord): boolean =>
  decision?.startsWith("launch:") === true ||
  graph.nodes.get(step.nodeId)?.declaration.kind === ComponentKind.Workflow;

/** What is looked for among the steps a fork skips. */
export interface Sought {
  /** The visits it was found at; `undefined` for one the record does not place. */
  readonly visits: readonly (Visit | undefined)[];
  /** Whether a step is one by itself. */
  readonly isOne?: (step: ExecutionStepRecord) => boolean;
}

/**
 * The steps to fork from, or before, instead of `index`: each main-path visit among the first `index` steps that is one of the
 * sought, launched one or has one in a child, as `<nodeId>:<visit>`, in the order they ran.
 */
export function placesBefore(
  record: Record,
  graph: ForkGraph,
  index: number,
  { visits, isOne = () => false }: Sought,
): readonly string[] {
  const sought = new Set(
    visits.filter((visit): visit is Visit => visit !== undefined).map(targetText),
  );
  const ended = new Set(record.steps.map(({ step }) => targetText(step)));
  // a visit of the main path that never ended is where the source rests: after every step that did
  const isPlaced = (visit: Visit | undefined): boolean =>
    visit !== undefined && (ended.has(targetText(visit)) || isMainPath(graph, visit.nodeId));
  const isUnclear = !visits.every(isPlaced);
  const found = new Set<string>();
  let onPath: string | undefined;
  for (const one of record.steps.slice(0, index)) {
    // a branch cannot be forked from: its launch, the last step of the main path before it, stands for it
    if (onPath === undefined || isMainPath(graph, one.step.nodeId)) onPath = targetText(one.step);
    const isSought = sought.has(targetText(one.step)) || isOne(one);
    if (isSought || (isUnclear && isLaunch(graph, one))) found.add(onPath);
  }
  return [...found];
}

/** Whether `child`, or one it launched at any depth, is one of the sought. */
export const isWithin = (
  child: ChildExecutionRecord,
  isOne: (child: ChildExecutionRecord) => boolean,
): boolean => isOne(child) || child.children.some((one) => isWithin(one, isOne));

/** The visits that launched a child one of the sought is in. */
export const launchesOfChildren = (
  { children }: Pick<ExecutionHistoryRecord, "children">,
  isOne: (child: ChildExecutionRecord) => boolean,
): readonly Visit[] =>
  children.filter((child) => isWithin(child, isOne)).map(({ launchedBy }) => launchedBy);
