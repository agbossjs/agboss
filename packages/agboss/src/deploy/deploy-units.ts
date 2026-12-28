import { DeployTarget, type DeployUnit, type DeployRole } from "./deploy-model.js";
import { runOf, type CommandRun } from "./deploy-command.js";
import {
  appContainerOf,
  commandOf,
  repositoryOf,
  preStopSecondsOf,
  probeOf,
} from "./deploy-containers.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import { isMigrationJob, roleOf } from "./deploy-role.js";
import { storageOf } from "./deploy-storage.js";
import { MAX_REPLICAS_LABEL, ROLE_LABEL } from "./generate-types.js";
import type { Parsed } from "./manifest-read.js";

/** One Kubernetes, Cloud Run or ECS document as a workload; `undefined` for one that runs nothing of the application. */
export type UnitReader = (document: Parsed, reading: Reading) => DeployUnit | undefined;

export const nameOf = (document: Parsed): string =>
  textAt(document, "metadata", "name") ?? textAt(document, "kind") ?? "(unnamed)";

export const isOfApi = (document: Parsed, prefix: string): boolean =>
  (textAt(document, "apiVersion") ?? "").startsWith(prefix);

export const labelOf = (document: Parsed, reading: Reading): string | undefined =>
  reading.text(document, "metadata", "labels", ROLE_LABEL);

/** The words of a container, and what they run. */
export function processOf(
  container: Parsed | undefined,
  reading: Reading,
): { readonly words: readonly string[]; readonly run: CommandRun } {
  const words = commandOf(container, reading);
  return { words, run: runOf(words) };
}

/** The one-shot migration of a rollout, as a unit: one pod with one pool, no probe and no drain. */
export const migrationUnit = (
  file: string,
  target: DeployTarget,
  name: string,
  container: Parsed | undefined,
): DeployUnit => ({
  file,
  target,
  name,
  image: repositoryOf(container),
  kind: "Job",
  role: "migrate" satisfies DeployRole,
  minReplicas: 1,
  maxReplicas: 1,
  graceSeconds: undefined,
  preStopSeconds: 0,
  liveness: undefined,
  readiness: undefined,
  cpuAlwaysAllocated: undefined,
  fargate: false,
  storage: undefined,
});

const POD = ["spec", "template", "spec"] as const;

/** The containers that start before the application and run beside it: `initContainers` that are always restarted. */
const sidecarsOf = (document: Parsed, reading: Reading): readonly Parsed[] =>
  reading
    .list(document, ...POD, "initContainers")
    .filter((one) => at(one, "restartPolicy") === "Always");

/** The replicas a workload says; with none said the platform starts one and keeps the count it finds. */
function replicasOf(document: Parsed, name: string, reading: Reading) {
  const given = reading.count(document, "spec", "replicas");
  const most = reading.spelledCount(document, "metadata", "annotations", MAX_REPLICAS_LABEL);
  const replicas = given ?? 1;
  const isSaid = (at(document, "spec", "replicas") ?? null) !== null;
  return {
    minReplicas: replicas,
    maxReplicas: Math.max(most ?? replicas, replicas),
    replicasUnknown: isSaid
      ? undefined
      : `${name} says no replicas and no autoscaler in the manifests names it: Kubernetes starts one, and keeps the count it finds. Give it spec.replicas`,
  };
}

/** Kubernetes' own `maxSurge`, for a rolling update that names none. */
const DEFAULT_SURGE = { percent: 25 };

/** The pods an update starts beside the old ones: `maxSurge` of a rolling `Deployment`; a `StatefulSet` replaces each. */
function surgeOf(document: Parsed, reading: Reading): DeployUnit["surge"] {
  if (textAt(document, "kind") !== "Deployment") return undefined;
  if (textAt(document, "spec", "strategy", "type") === "Recreate") return undefined;
  const path = ["spec", "strategy", "rollingUpdate", "maxSurge"] as const;
  // Stryker disable next-line StringLiteral: equivalent: mutant fallback text does not match /^(\d+)%$/
  const percent = /^(\d+)%$/.exec(textAt(document, ...path) ?? "")?.[1];
  if (percent !== undefined) return { percent: Number(percent) };
  const pods = reading.count(document, ...path);
  return pods === undefined ? DEFAULT_SURGE : { pods };
}

const SERVING_KINDS = ["Deployment", "StatefulSet"];

/** A Kubernetes `Deployment` or `StatefulSet`, or the `Job` that migrates. */
export const kubernetesUnit: UnitReader = (document, reading) => {
  const name = nameOf(document);
  const kind = textAt(document, "kind") ?? "";
  if (kind === "Job" && isOfApi(document, "batch/")) {
    const containers = reading.list(document, ...POD, "containers");
    const processes = containers.map((one) => processOf(one, reading));
    return isMigrationJob(labelOf(document, reading), processes)
      ? migrationUnit(reading.file, DeployTarget.Kubernetes, name, containers[0])
      : undefined;
  }
  if (!SERVING_KINDS.includes(kind)) return undefined;
  const container = appContainerOf(
    name,
    reading.list(document, ...POD, "containers"),
    reading,
    sidecarsOf(document, reading),
  );
  if (container === undefined) return undefined;
  const { words, run } = processOf(container, reading);
  return {
    file: reading.file,
    target: DeployTarget.Kubernetes,
    name,
    kind,
    image: repositoryOf(container),
    role: roleOf(name, { label: labelOf(document, reading), run }, reading),
    ...replicasOf(document, name, reading),
    surge: surgeOf(document, reading),
    graceSeconds: reading.count(document, ...POD, "terminationGracePeriodSeconds") ?? 30,
    preStopSeconds: preStopSecondsOf(name, container, reading),
    liveness: probeOf(container, "livenessProbe", reading),
    readiness: probeOf(container, "readinessProbe", reading),
    startup: probeOf(container, "startupProbe", reading),
    cpuAlwaysAllocated: undefined,
    fargate: false,
    storage: storageOf(document, container, words, reading),
  };
};
