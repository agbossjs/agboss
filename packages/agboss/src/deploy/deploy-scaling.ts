import { textAt, type Reading } from "./deploy-read.js";
import { triggersOf } from "./deploy-keda.js";
import type { DeployUnit, ScaleTrigger } from "./deploy-model.js";
import type { Parsed } from "./manifest-read.js";

/** The replicas an autoscaler keeps its target between. */
export interface ScaleBounds {
  readonly file: string;
  /** The workload it scales: `Deployment/orders`. */
  readonly target: string;
  readonly min: number;
  readonly max: number;
  readonly triggers: readonly ScaleTrigger[];
}

/** The autoscalers, each with where its bounds are and what the platform takes for one it does not name. */
const SCALERS = new Map([
  ["ScaledObject", { min: "minReplicaCount", max: "maxReplicaCount", rest: 0, most: 100 }],
  ["HorizontalPodAutoscaler", { min: "minReplicas", max: "maxReplicas", rest: 1, most: undefined }],
]);

/** The bounds of a KEDA `ScaledObject` or a `HorizontalPodAutoscaler`; `undefined` for any other document. */
export function scaleBoundsOf(document: Parsed, reading: Reading): ScaleBounds | undefined {
  const kind = textAt(document, "kind") ?? "";
  const scaler = SCALERS.get(kind);
  if (scaler === undefined) return undefined;
  const name = reading.text(document, "spec", "scaleTargetRef", "name");
  const max = reading.count(document, "spec", scaler.max) ?? scaler.most;
  if (name === undefined || max === undefined) {
    reading.unreadable(`a ${kind}`, "does not say what it scales, or how far");
    return undefined;
  }
  const min = reading.count(document, "spec", scaler.min) ?? scaler.rest;
  return {
    file: reading.file,
    target: `${reading.text(document, "spec", "scaleTargetRef", "kind") ?? "Deployment"}/${name}`,
    // idleReplicaCount is where KEDA rests with no trigger active, whatever the minimum of an active one
    min: Math.min(min, reading.count(document, "spec", "idleReplicaCount") ?? min),
    max,
    triggers: triggersOf(document, reading),
  };
}

const keyOf = (unit: DeployUnit): string => `${unit.kind}/${unit.name}`;

/** The autoscalers whose workload is in none of the manifests: the bounds that nothing was held to. */
export const strayBounds = (
  bounds: readonly ScaleBounds[],
  units: readonly DeployUnit[],
): readonly ScaleBounds[] =>
  bounds.filter(({ target }) => !units.some((unit) => keyOf(unit) === target));

/** `unit` with the replicas of the autoscalers that name it, the widest of them, in place of its own. */
export function scaledUnit(unit: DeployUnit, bounds: readonly ScaleBounds[]): DeployUnit {
  const own = bounds.filter(({ target }) => target === keyOf(unit));
  if (own.length === 0) return unit;
  return {
    ...unit,
    replicasUnknown: undefined,
    minReplicas: Math.min(...own.map(({ min }) => min)),
    maxReplicas: Math.max(...own.map(({ max }) => max)),
    triggers: own.flatMap(({ triggers }) => triggers),
  };
}
