import { errorHandlerOf } from "../flow/runtime/graph-model.js";
import type { HandledErrorRecord } from "../flow/runtime/child-records.js";
import type { SidePathRecord } from "../flow/runtime/limits.js";
import {
  bareRecordOf,
  ComponentKind,
  type OutdatedValueRecord,
  type ScopeRecords,
  type ScopeValueRecord,
} from "../flow/runtime/records.js";
import { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ForkGraph, ForkRehydrated, ForkSource, ForkVisit } from "./fork-types.js";

/**
 * The state of a source right before a visit (#1621 §3): the path scope and the outdated values the steps before
 * it left, with the counters and the failure its side path took in. A pure projection: the same record and index
 * give the same state on every machine.
 */

/** `${nodeId}:${visitNumber}/${slot}` → `${nodeId}:${visitNumber}`: the step that wrote the value; `undefined` for any other text. */
export const writerOf = (valueId: string): string | undefined =>
  /^([^:/]+:\d+)\//.exec(valueId)?.[1];

const isOutdated = (value: ScopeValueRecord): value is OutdatedValueRecord => "outdated" in value;

/** A value as the scope holds it: the mark of the cascade that moved it out is not part of it. */
const withoutMark = (value: ScopeValueRecord): ScopeValueRecord =>
  Object.fromEntries(
    Object.entries(value).filter(([field]) => field !== "outdated"),
  ) as ScopeValueRecord;

const stepKey = ({ step }: ExecutionStepRecord): string =>
  `${step.nodeId}:${String(step.visitNumber)}`;

/** The values left in the scope and in the outdated list by the first `index` steps. */
function valuesBefore(source: ForkSource, index: number) {
  const done = source.steps.slice(0, index);
  const order = new Map(done.map((step, at) => [stepKey(step), at]));
  const has = (valueId: string): boolean => {
    const writer = writerOf(valueId);
    return writer !== undefined && order.has(writer);
  };
  const writtenAt = (valueId: string): number => order.get(writerOf(valueId) ?? "") ?? -1;
  const all: readonly (ScopeValueRecord | OutdatedValueRecord)[] = [
    ...source.scope,
    ...source.outdatedValues,
  ];
  const current = all
    .filter((value) => has(value.valueId))
    .filter((value) => !isOutdated(value) || !has(value.outdated.byValueId))
    .sort((left, right) => writtenAt(left.valueId) - writtenAt(right.valueId));
  const scope: Record<string, ScopeValueRecord> = {};
  for (const value of current) scope[value.slot] = withoutMark(value);
  const outdatedValues = source.outdatedValues.filter(
    (value) => has(value.valueId) && has(value.outdated.byValueId),
  );
  return { done, scope: scope as ScopeRecords, outdatedValues };
}

const isStepCounted = (graph: ForkGraph, nodeId: string): boolean => {
  const kind = graph.nodes.get(nodeId)?.kind;
  return kind === ComponentKind.Agent || kind === ComponentKind.Router;
};

/** The failures the steps before the visit handled, each with the first node of the side path that took it. */
function handledBefore(
  done: readonly ExecutionStepRecord[],
  graph: ForkGraph,
  entered: ForkVisit,
): readonly HandledErrorRecord[] {
  return done.flatMap((one) => {
    const exits = graph.nodes.get(one.step.nodeId)?.exits;
    if (one.error === undefined || exits === undefined) return [];
    const by = errorHandlerOf(exits, one.error)?.to ?? entered.nodeId;
    const kind = graph.nodes.get(by)?.kind ?? ComponentKind.Agent;
    return [{ error: one.error, at: one.step.component, by: bareRecordOf(by, kind) }];
  });
}

/** The side path a visit is entered on when the step before it failed and its `.onError` took the failure in. */
const sidePathOf = (
  last: ExecutionStepRecord | undefined,
  handled: HandledErrorRecord | undefined,
  entered: ForkVisit,
): SidePathRecord | null =>
  last?.error === undefined
    ? null
    : {
        next: entered.nodeId,
        isAfterLimit: last.error.code.startsWith("limit."),
        owed: [],
        ...(handled === undefined ? {} : { handled }),
      };

/** The state right before `target`: what the graph is entered with, as `ExecutionState` channels. */
export function stateBefore(
  source: ForkSource,
  graph: ForkGraph,
  target: ForkVisit,
): ForkRehydrated {
  const { done, scope, outdatedValues } = valuesBefore(source, target.index);
  const path = done.map((one) => one.step.nodeId);
  const visits: Record<string, number> = {};
  for (const nodeId of path) visits[nodeId] = (visits[nodeId] ?? 0) + 1;
  const last = done.at(-1);
  const handledErrors = handledBefore(done, graph, target);
  return {
    target,
    start: source.start.name,
    startInput: source.input,
    scope,
    outdatedValues,
    path,
    visits,
    steps: path.filter((nodeId) => isStepCounted(graph, nodeId)).length,
    lastError: last?.error ?? null,
    sidePath: sidePathOf(last, handledErrors.at(-1), target),
    handledErrors,
    stepRecords: done.map((one) => ({ ...one, spend: CostReport.fromUsage([]), isReplayed: true })),
    skippedUpstreamSteps: done.length,
    rehydratedSlots: Object.keys(scope),
  };
}
