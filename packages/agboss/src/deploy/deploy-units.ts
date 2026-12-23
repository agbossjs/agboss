import {
  DeployTarget,
  type DeployStorage,
  type DeployUnit,
  type DeployRole,
} from "./deploy-model.js";
import { appContainerOf, preStopSecondsOf, probeOf } from "./deploy-containers.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import { isMigrationJob, roleOf } from "./deploy-role.js";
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

/** The words a container runs: its command and its arguments. */
export const commandOf = (container: Parsed | undefined, reading: Reading): readonly string[] => [
  ...reading.words(container, "command"),
  ...reading.words(container, "args"),
];

/** The one-shot migration of a rollout, as a unit: one pod with one pool, no probe and no drain. */
export const migrationUnit = (file: string, target: DeployTarget, name: string): DeployUnit => ({
  file,
  target,
  name,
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

/** The volumes of the pod that are a claim, by name: what outlives the pod. */
function claimsOf(document: Parsed, reading: Reading): ReadonlySet<string | undefined> {
  const volumes = reading
    .list(document, ...POD, "volumes")
    .filter((volume) => at(volume, "persistentVolumeClaim", "claimName") !== undefined)
    .map((volume) => textAt(volume, "name"));
  const templates = reading
    .list(document, "spec", "volumeClaimTemplates")
    .map((template) => textAt(template, "metadata", "name"));
  return new Set([...volumes, ...templates]);
}

/** Where the container's files outlive the pod, what its environment says, and whether an update runs two pods at once. */
function storageOf(document: Parsed, container: Parsed, reading: Reading): DeployStorage {
  const claims = claimsOf(document, reading);
  return {
    mounts: reading
      .list(container, "volumeMounts")
      .filter((mount) => claims.has(textAt(mount, "name")) && at(mount, "readOnly") !== true)
      .flatMap((mount) => textAt(mount, "mountPath") ?? []),
    environment: new Map(
      reading
        .list(container, "env")
        .map((one) => [textAt(one, "name") ?? "", textAt(one, "value")] as const),
    ),
    overlapsOnUpdate:
      textAt(document, "kind") === "Deployment" &&
      textAt(document, "spec", "strategy", "type") !== "Recreate",
  };
}

const SERVING_KINDS = ["Deployment", "StatefulSet"];

/** A Kubernetes `Deployment` or `StatefulSet`, or the `Job` that migrates. */
export const kubernetesUnit: UnitReader = (document, reading) => {
  const name = nameOf(document);
  const kind = textAt(document, "kind") ?? "";
  if (kind === "Job" && isOfApi(document, "batch/")) {
    const words = reading
      .list(document, ...POD, "containers")
      .flatMap((one) => commandOf(one, reading));
    return isMigrationJob(labelOf(document, reading), words)
      ? migrationUnit(reading.file, DeployTarget.Kubernetes, name)
      : undefined;
  }
  if (!SERVING_KINDS.includes(kind)) return undefined;
  const container = appContainerOf(name, reading.list(document, ...POD, "containers"), reading);
  if (container === undefined) return undefined;
  const replicas = reading.count(document, "spec", "replicas") ?? 1;
  const most = reading.spelledCount(document, "metadata", "annotations", MAX_REPLICAS_LABEL);
  return {
    file: reading.file,
    target: DeployTarget.Kubernetes,
    name,
    kind,
    role: roleOf(
      name,
      { label: labelOf(document, reading), words: commandOf(container, reading) },
      reading,
    ),
    minReplicas: replicas,
    maxReplicas: Math.max(most ?? replicas, replicas),
    graceSeconds: reading.count(document, ...POD, "terminationGracePeriodSeconds") ?? 30,
    preStopSeconds: preStopSecondsOf(name, container, reading),
    liveness: probeOf(container, "livenessProbe", reading),
    readiness: probeOf(container, "readinessProbe", reading),
    cpuAlwaysAllocated: undefined,
    fargate: false,
    storage: storageOf(document, container, reading),
  };
};
