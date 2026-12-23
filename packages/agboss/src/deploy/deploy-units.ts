import { DeployTarget, type DeployUnit } from "./deploy-model.js";
import { at, listAt, numberAt, probeOf, roleLabelOf, roleOf, textAt } from "./deploy-read.js";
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

export const kubernetesUnit: UnitReader = (document, file) => {
  const kind = textAt(document, "kind");
  const name = textAt(document, "metadata", "name") ?? kind ?? "";
  const label = roleLabelOf(document, "metadata", "labels");
  if (kind === "Job" && textAt(document, "apiVersion")?.startsWith("batch/") === true)
    return { ...MIGRATION, file, target: DeployTarget.Kubernetes, name, role: "migrate" };
  if (kind !== "Deployment") return undefined;
  const container = listAt(document, "spec", "template", "spec", "containers")[0];
  const replicas = numberAt(document, "spec", "replicas") ?? 1;
  const sleeps = SLEEP.exec(listAt(container, "lifecycle", "preStop", "exec", "command").join(" "));
  return {
    file,
    target: DeployTarget.Kubernetes,
    name,
    role: roleOf(label, listAt(container, "args")),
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

export const cloudRunUnit: UnitReader = (document, file) => {
  const kind = textAt(document, "kind");
  const name = textAt(document, "metadata", "name") ?? kind ?? "";
  const label = roleLabelOf(document, "metadata", "labels");
  if (kind === "Job" && textAt(document, "apiVersion")?.startsWith("run.googleapis.com") === true)
    return { ...MIGRATION, file, target: DeployTarget.CloudRun, name, role: "migrate" };
  const api = textAt(document, "apiVersion") ?? "";
  const isCloudRun = api.startsWith("serving.knative.dev") || api.startsWith("run.googleapis.com");
  if (!isCloudRun || (kind !== "Service" && kind !== "WorkerPool")) return undefined;
  const notes = ["spec", "template", "metadata", "annotations"] as const;
  const container = listAt(document, "spec", "template", "spec", "containers")[0];
  const minimum = numberAt(document, ...notes, "autoscaling.knative.dev/minScale") ?? 0;
  const throttle = textAt(document, ...notes, "run.googleapis.com/cpu-throttling");
  return {
    file,
    target: DeployTarget.CloudRun,
    name,
    role: roleOf(label, listAt(container, "args")),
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

export const ecsUnit: UnitReader = (document, file) => {
  const container = listAt(document, "containerDefinitions")[0];
  if (container === undefined) return undefined;
  const tag = (key: string): string | undefined => {
    const found = listAt(document, "tags").find((one) => textAt(one, "key") === key);
    return textAt(found, "value");
  };
  const role = roleOf(tag("agboss.dev/role"), listAt(container, "command"));
  const check = at(container, "healthCheck");
  const min = Number(tag("agboss.dev/min-replicas") ?? 1);
  const path = HEALTH_PATH.exec(listAt(check, "command").join(" "))?.[1];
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
    liveness:
      check === undefined || role === "migrate"
        ? undefined
        : {
            path,
            periodSeconds: numberAt(check, "interval") ?? 30,
            timeoutSeconds: numberAt(check, "timeout") ?? 5,
            failureThreshold: numberAt(check, "retries") ?? 3,
          },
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
