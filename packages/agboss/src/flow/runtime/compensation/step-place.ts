import type { CompensationEntry } from "../../compensation.js";

/** A step's place in its tree, the same each time it runs (#1850): the visit of its node, or its branch of a launch. */
export const placeOf = (executionId: string, at: readonly [string, number]): string =>
  JSON.stringify([executionId, ...at]);

/** The place of the step that opened an entry. */
export const placeOfEntry = (entry: CompensationEntry): string =>
  entry.launchId === undefined || entry.branchIndex === undefined
    ? placeOf(entry.executionId, [entry.action, entry.compensated.visitNumber])
    : placeOf(entry.executionId, [entry.launchId, entry.branchIndex]);

/** A step and its visit as a person reads it: `pay-action:1`. */
export const stepTextOf = (nodeId: string, visitNumber: number): string =>
  `${nodeId}:${String(visitNumber)}`;
