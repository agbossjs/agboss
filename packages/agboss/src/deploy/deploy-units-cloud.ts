import { DeployTarget, type DeployProbe } from "./deploy-model.js";
import { appContainerOf, probeOf } from "./deploy-containers.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import { isMigrationJob, roleOf, runsMigration } from "./deploy-role.js";
import {
  commandOf,
  isOfApi,
  labelOf,
  migrationUnit,
  nameOf,
  type UnitReader,
} from "./deploy-units.js";
import { MAX_REPLICAS_LABEL, MIN_REPLICAS_LABEL, ROLE_LABEL } from "./generate-types.js";
import type { Parsed } from "./manifest-read.js";

const CLOUD_RUN_APIS = ["serving.knative.dev", "run.googleapis.com"] as const;
const POD = ["spec", "template", "spec"] as const;
const NOTES = ["spec", "template", "metadata", "annotations"] as const;

/** A Cloud Run `Service` or `WorkerPool`, or the `Job` that migrates. */
export const cloudRunUnit: UnitReader = (document, reading) => {
  if (!CLOUD_RUN_APIS.some((api) => isOfApi(document, api))) return undefined;
  const kind = textAt(document, "kind") ?? "";
  const name = nameOf(document);
  if (kind === "Job") {
    const words = reading
      .list(document, ...POD, "template", "spec", "containers")
      .flatMap((one) => commandOf(one, reading));
    return isMigrationJob(labelOf(document, reading), words)
      ? migrationUnit(reading.file, DeployTarget.CloudRun, name)
      : undefined;
  }
  if (!["Service", "WorkerPool"].includes(kind)) return undefined;
  const container = appContainerOf(name, reading.list(document, ...POD, "containers"), reading);
  if (container === undefined) return undefined;
  const throttled = reading.text(document, ...NOTES, "run.googleapis.com/cpu-throttling");
  return {
    file: reading.file,
    target: DeployTarget.CloudRun,
    name,
    kind,
    role: roleOf(
      name,
      { label: labelOf(document, reading), words: commandOf(container, reading) },
      reading,
    ),
    minReplicas: reading.spelledCount(document, ...NOTES, "autoscaling.knative.dev/minScale") ?? 0,
    maxReplicas:
      reading.spelledCount(document, ...NOTES, "autoscaling.knative.dev/maxScale") ?? 100,
    // the platform's own, fixed: [deploy.cloud-run-grace-exceeded] compares the application with it
    graceSeconds: undefined,
    preStopSeconds: 0,
    liveness: probeOf(container, "livenessProbe", reading),
    readiness: probeOf(container, "startupProbe", reading),
    cpuAlwaysAllocated: kind === "WorkerPool" ? undefined : throttled === "false",
    fargate: false,
    storage: undefined,
  };
};

const HEALTH_PATH = /https?:\/\/[^\s/"']+(\/[^\s"']*)/;

/** The container's `healthCheck` as a liveness probe, with the timers ECS takes when it names none. */
function healthCheckOf(container: Parsed, reading: Reading): DeployProbe | undefined {
  const check = at(container, "healthCheck");
  if (check === undefined) return undefined;
  return {
    path: HEALTH_PATH.exec(reading.words(check, "command").join(" "))?.[1],
    periodSeconds: reading.count(check, "interval") ?? 30,
    timeoutSeconds: reading.count(check, "timeout") ?? 5,
    failureThreshold: reading.count(check, "retries") ?? 3,
  };
}

/** An ECS task definition: a workload, or the migration's when its command is one. */
export const ecsUnit: UnitReader = (document, reading) => {
  const containers = reading.list(document, "containerDefinitions");
  if (containers.length === 0) return undefined;
  const name = textAt(document, "family") ?? "(unnamed)";
  const container = appContainerOf(name, containers, reading);
  if (container === undefined) return undefined;
  const tags = new Map(
    reading.list(document, "tags").map((tag) => [textAt(tag, "key"), at(tag, "value")] as const),
  );
  const tagged = { tag: Object.fromEntries(tags) as Parsed };
  const label = reading.text(tagged, "tag", ROLE_LABEL);
  const words = commandOf(container, reading);
  if (runsMigration(words)) return migrationUnit(reading.file, DeployTarget.Ecs, name);
  const min = reading.spelledCount(tagged, "tag", MIN_REPLICAS_LABEL) ?? 1;
  const most = reading.spelledCount(tagged, "tag", MAX_REPLICAS_LABEL) ?? min;
  return {
    file: reading.file,
    target: DeployTarget.Ecs,
    name,
    kind: "TaskDefinition",
    role: roleOf(name, { label, words }, reading),
    minReplicas: min,
    maxReplicas: Math.max(most, min),
    graceSeconds: reading.count(container, "stopTimeout") ?? 30,
    preStopSeconds: 0,
    liveness: healthCheckOf(container, reading),
    readiness: undefined,
    cpuAlwaysAllocated: undefined,
    fargate: reading.words(document, "requiresCompatibilities").includes("FARGATE"),
    storage: undefined,
  };
};
