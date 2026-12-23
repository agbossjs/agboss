import { DeployTarget, type DeployProbe, type DeployUnit } from "./deploy-model.js";
import {
  at,
  commandAt,
  listAt,
  numberAt,
  probeOf,
  roleLabelOf,
  roleOf,
  textAt,
} from "./deploy-read.js";
import { MAX_REPLICAS_LABEL } from "./generate-types.js";
import type { Parsed } from "./yaml-scalar.js";

/** One Kubernetes, Cloud Run or ECS document as a workload; `undefined` for a kind that runs nothing of the application. */
export type UnitReader = (document: Parsed, file: string) => DeployUnit | undefined;

const SLEEP = /sleep\s+(\d+)/;
const K8S_PROBE = { period: 10, timeout: 1, threshold: 3 };

const MIGRATION = {
  minReplicas: 1,
  maxReplicas: 1,
  graceSeconds: undefined,
  preStopSeconds: 0,
  liveness: undefined,
  readiness: undefined,
  cpuAlwaysAllocated: undefined,
  fargate: false,
} as const;

const nameOf = (document: Parsed): string =>
  textAt(document, "metadata", "name") ?? textAt(document, "kind") ?? "";

const isOfApi = (document: Parsed, prefix: string): boolean =>
  (textAt(document, "apiVersion") ?? "").startsWith(prefix);

const isJob = (document: Parsed, api: string): boolean =>
  textAt(document, "kind") === "Job" && isOfApi(document, api);

export const kubernetesUnit: UnitReader = (document, file) => {
  const name = nameOf(document);
  if (isJob(document, "batch/"))
    return { ...MIGRATION, file, target: DeployTarget.Kubernetes, name, role: "migrate" };
  if (textAt(document, "kind") !== "Deployment") return undefined;
  const container = listAt(document, "spec", "template", "spec", "containers")[0];
  const replicas = numberAt(document, "spec", "replicas") ?? 1;
  const sleeps = SLEEP.exec(commandAt(container, "lifecycle", "preStop", "exec", "command"));
  return {
    file,
    target: DeployTarget.Kubernetes,
    name,
    role: roleOf(roleLabelOf(document, "metadata", "labels"), listAt(container, "args")),
    minReplicas: replicas,
    maxReplicas: numberAt(document, "metadata", "annotations", MAX_REPLICAS_LABEL) ?? replicas,
    graceSeconds:
      numberAt(document, "spec", "template", "spec", "terminationGracePeriodSeconds") ?? 30,
    preStopSeconds: Number(sleeps?.[1] ?? 0),
    liveness: probeOf(at(container, "livenessProbe"), K8S_PROBE),
    readiness: probeOf(at(container, "readinessProbe"), K8S_PROBE),
    cpuAlwaysAllocated: undefined,
    fargate: false,
  };
};

const CLOUD_RUN_APIS = ["serving.knative.dev", "run.googleapis.com"] as const;

export const cloudRunUnit: UnitReader = (document, file) => {
  const kind = textAt(document, "kind") ?? "";
  const name = nameOf(document);
  if (isJob(document, "run.googleapis.com"))
    return { ...MIGRATION, file, target: DeployTarget.CloudRun, name, role: "migrate" };
  const isCloudRun = CLOUD_RUN_APIS.some((api) => isOfApi(document, api));
  if (!isCloudRun || !["Service", "WorkerPool"].includes(kind)) return undefined;
  const notes = ["spec", "template", "metadata", "annotations"] as const;
  const container = listAt(document, "spec", "template", "spec", "containers")[0];
  const minimum = numberAt(document, ...notes, "autoscaling.knative.dev/minScale") ?? 0;
  const throttle = textAt(document, ...notes, "run.googleapis.com/cpu-throttling");
  return {
    file,
    target: DeployTarget.CloudRun,
    name,
    role: roleOf(roleLabelOf(document, "metadata", "labels"), listAt(container, "args")),
    minReplicas: minimum,
    maxReplicas: numberAt(document, ...notes, "autoscaling.knative.dev/maxScale") ?? 100,
    // the platform's own, fixed: [deploy.cloud-run-grace-exceeded] compares the application with it
    graceSeconds: undefined,
    preStopSeconds: 0,
    liveness: probeOf(at(container, "livenessProbe"), K8S_PROBE),
    readiness: probeOf(at(container, "startupProbe"), K8S_PROBE),
    cpuAlwaysAllocated: kind === "WorkerPool" ? undefined : throttle === "false",
    fargate: false,
  };
};

const HEALTH_PATH = /https?:\/\/[^\s/"']+(\/[^\s"']*)/;

/** The container's `healthCheck` as a liveness probe, with the timers ECS takes when it names none. */
function healthCheckOf(container: Parsed): DeployProbe | undefined {
  const check = at(container, "healthCheck");
  if (check === undefined) return undefined;
  return {
    path: HEALTH_PATH.exec(commandAt(check, "command"))?.[1],
    periodSeconds: numberAt(check, "interval") ?? 30,
    timeoutSeconds: numberAt(check, "timeout") ?? 5,
    failureThreshold: numberAt(check, "retries") ?? 3,
  };
}

export const ecsUnit: UnitReader = (document, file) => {
  const container = listAt(document, "containerDefinitions")[0];
  if (container === undefined) return undefined;
  const tag = (key: string): string | undefined => {
    const found = listAt(document, "tags").find((one) => textAt(one, "key") === key);
    return textAt(found, "value");
  };
  const role = roleOf(tag("agboss.dev/role"), listAt(container, "command"));
  const min = Number(tag("agboss.dev/min-replicas") ?? 1);
  return {
    ...(role === "migrate" ? MIGRATION : {}),
    file,
    target: DeployTarget.Ecs,
    name: textAt(document, "family") ?? "",
    role,
    minReplicas: min,
    maxReplicas: Number(tag("agboss.dev/max-replicas") ?? min),
    graceSeconds: numberAt(container, "stopTimeout") ?? 30,
    preStopSeconds: 0,
    liveness: role === "migrate" ? undefined : healthCheckOf(container),
    readiness: undefined,
    cpuAlwaysAllocated: undefined,
    fargate: listAt(document, "requiresCompatibilities").includes("FARGATE"),
  };
};

/** The ScaledObject's own bounds of the Deployment it scales (`scaleTargetRef.name`): they win over the Deployment's. */
export function scaledBounds(
  documents: readonly Parsed[],
): ReadonlyMap<string, { readonly min: number; readonly max: number }> {
  const bounds = new Map<string, { readonly min: number; readonly max: number }>();
  for (const document of documents) {
    const target = textAt(document, "spec", "scaleTargetRef", "name");
    if (textAt(document, "kind") !== "ScaledObject" || target === undefined) continue;
    bounds.set(target, {
      min: numberAt(document, "spec", "minReplicaCount") ?? 0,
      max: numberAt(document, "spec", "maxReplicaCount") ?? 100,
    });
  }
  return bounds;
}
