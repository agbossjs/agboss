import {
  type OutdatedValueRecord,
  type ScopeRecords,
  type ScopeValueRecord,
} from "../flow/runtime/records.js";
import { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import { countersAfter } from "./fork-counters.js";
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
  const writtenAt = (valueId: string): number =>
    order.get(
      // Stryker disable next-line StringLiteral: equivalent: has(value.valueId) guarantees writerOf(valueId) is defined
      writerOf(valueId) ?? "",
    ) ??
    // Stryker disable next-line UnaryOperator: unreachable: has(value.valueId) guarantees writer is in order
    -1;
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

/** The state right before `target`: what the graph is entered with, as `ExecutionState` channels. */
export function stateBefore(
  source: ForkSource,
  graph: ForkGraph,
  target: ForkVisit,
): ForkRehydrated {
  const { done, scope, outdatedValues } = valuesBefore(source, target.index);
  return {
    target,
    start: source.start.name,
    startInput: source.input,
    scope,
    outdatedValues,
    path: done.map((one) => one.step.nodeId),
    ...countersAfter(source, done, graph, target.nodeId),
    stepRecords: done.map((one) => ({ ...one, spend: CostReport.fromUsage([]), isReplayed: true })),
    skippedUpstreamSteps: done.length,
    rehydratedSlots: Object.keys(scope),
  };
}
