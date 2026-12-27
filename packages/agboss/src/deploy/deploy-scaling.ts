import { textAt, type Reading } from "./deploy-read.js";
import { triggersOf } from "./deploy-keda.js";
import {
  DeploySeverity,
  type DeployProblem,
  type DeployUnit,
  type ScaleTrigger,
} from "./deploy-model.js";
import type { Parsed } from "./manifest-read.js";

/** The replicas an autoscaler keeps its target between. */
export interface ScaleBounds {
  readonly file: string;
  readonly namespace?: string | undefined;
  /** The workload it scales: `Deployment/orders`. */
  readonly target: string;
  readonly min: number;
  readonly max: number;
  readonly triggers: readonly ScaleTrigger[];
  readonly isPausedAtZero: boolean;
}

/** The autoscalers, each with where its bounds are and what the platform takes for one it does not name. */
const SCALERS = new Map([
  ["ScaledObject", { min: "minReplicaCount", max: "maxReplicaCount", rest: 0, most: 100 }],
  ["HorizontalPodAutoscaler", { min: "minReplicas", max: "maxReplicas", rest: 1, most: undefined }],
]);

/** The least an autoscaler leaves: `idleReplicaCount` is where KEDA rests with no trigger active, whatever the minimum of an active one. */
function restOf(
  document: Parsed,
  scaler: { readonly min: string; readonly rest: number },
  reading: Reading,
): number {
  const min = reading.count(document, "spec", scaler.min) ?? scaler.rest;
  return Math.min(min, reading.count(document, "spec", "idleReplicaCount") ?? min);
}

/** KEDA holds the workload at this many while the annotation is there, whatever the triggers say. */
const PAUSED_REPLICAS = "autoscaling.keda.sh/paused-replicas";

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
  const paused = reading.spelledCount(document, "metadata", "annotations", PAUSED_REPLICAS);
  return {
    file: reading.file,
    target: `${reading.text(document, "spec", "scaleTargetRef", "kind") ?? "Deployment"}/${name}`,
    min: Math.min(restOf(document, scaler, reading), paused ?? Infinity),
    max: Math.max(max, paused ?? 0),
    isPausedAtZero: paused === 0,
    triggers: triggersOf(document, reading),
  };
}

/** A workload by what an autoscaler names it by. */
export type ScaleTarget = Pick<DeployUnit, "kind" | "name" | "namespace">;

const isTargetOf = ({ target }: ScaleBounds, unit: ScaleTarget): boolean =>
  target === `${unit.kind}/${unit.name}`;

/** Whether an autoscaler scales `unit`: the same namespace too; `undefined` when only one of the two says one. */
function scales(bounds: ScaleBounds, unit: ScaleTarget): boolean | undefined {
  if (!isTargetOf(bounds, unit)) return false;
  if (bounds.namespace === unit.namespace) return true;
  return bounds.namespace === undefined || unit.namespace === undefined ? undefined : false;
}

const unverified = (code: string, file: string, message: string): DeployProblem => ({
  code,
  severity: DeploySeverity.Unverified,
  file,
  message,
});

/** The autoscalers of which nothing was applied: the workload is in none of the manifests, those left out included, or may be another namespace's. */
export const unmatchedBounds = (
  bounds: readonly ScaleBounds[],
  units: readonly ScaleTarget[],
): readonly DeployProblem[] =>
  bounds.flatMap((one) => {
    const found = units.map((unit) => scales(one, unit));
    if (found.includes(true)) return [];
    const { file, target } = one;
    return [
      found.includes(undefined)
        ? unverified(
            "deploy.scale-target-not-verified",
            file,
            `an autoscaler scales ${target}, and only one of the two names a namespace: whether it is the same workload is not known. Give both their metadata.namespace`,
          )
        : unverified(
            "deploy.workload-not-checked",
            file,
            `an autoscaler scales ${target}${one.namespace === undefined ? "" : ` of ${one.namespace}`}, which is in none of the manifests: its replicas are not counted. Check the two together`,
          ),
    ];
  });

// Stryker disable next-line StringLiteral: equivalent: keyOf compares namespace equality and no real namespace equals the mutant text
const keyOf = ({ namespace = "", kind, name }: DeployUnit): string =>
  `${namespace}/${kind}/${name}`;

/** The workloads that are in the manifests twice, which nothing tells apart: an autoscaler, and the platform, take one for the other. */
export function repeatedUnits(units: readonly DeployUnit[]): readonly DeployProblem[] {
  const first = new Map<string, DeployUnit>();
  return units.flatMap((unit) => {
    const known = first.get(keyOf(unit));
    if (known === undefined) {
      first.set(keyOf(unit), unit);
      return [];
    }
    return [
      unverified(
        "deploy.workload-repeated",
        unit.file,
        `${unit.kind} ${unit.name} is in ${known.file} and in ${unit.file}, in no namespace that tells them apart: which one is applied is not known. Give each its metadata.namespace, or check one environment at a time`,
      ),
    ];
  });
}

/** `unit` with the replicas of the autoscalers that name it, the widest of them, in place of its own. */
export function scaledUnit(unit: DeployUnit, bounds: readonly ScaleBounds[]): DeployUnit {
  const own = bounds.filter((one) => scales(one, unit) === true);
  if (own.length === 0) return unit;
  return {
    ...unit,
    replicasUnknown: undefined,
    minReplicas: Math.min(...own.map(({ min }) => min)),
    maxReplicas: Math.max(...own.map(({ max }) => max)),
    triggers: own.flatMap(({ triggers }) => triggers),
    isPausedAtZero: own.some((one) => one.isPausedAtZero),
  };
}
