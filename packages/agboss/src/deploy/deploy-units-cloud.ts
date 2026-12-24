import { DeploySeverity, DeployTarget, type DeployProbe } from "./deploy-model.js";
import { appContainerOf, probeOf, repositoryOf } from "./deploy-containers.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import { isMigrationJob, isMigrationTask, roleOf } from "./deploy-role.js";
import { isOfApi, migrationUnit, nameOf, processOf, type UnitReader } from "./deploy-units.js";
import {
  CLOUD_RUN_ROLE_LABEL,
  MAX_REPLICAS_LABEL,
  MIN_REPLICAS_LABEL,
  ROLE_LABEL,
} from "./generate-types.js";
import type { Parsed } from "./manifest-read.js";

const CLOUD_RUN_APIS = ["serving.knative.dev", "run.googleapis.com"] as const;
const POD = ["spec", "template", "spec"] as const;
const NOTES = ["spec", "template", "metadata", "annotations"] as const;

const cloudRunLabelOf = (document: Parsed, reading: Reading): string | undefined =>
  reading.text(document, "metadata", "labels", CLOUD_RUN_ROLE_LABEL);

/** The most instances a revision has when nothing says it. */
const CLOUD_RUN_MOST = 100;

/** The most instances of a service and of its revision: the lower of the two limits applies. */
const lowerOf = (ofService = Infinity, ofRevision = CLOUD_RUN_MOST): number =>
  Math.min(ofService, ofRevision);

/**
 * The instances of a Cloud Run resource: the count of a manual scaling (the only one a `WorkerPool` has in its manifest), else what
 * its autoscaler keeps between — of a minimum of the service and one of the revision the higher one counts, of two maximums the lower.
 */
function instancesOf(document: Parsed, name: string, reading: Reading) {
  const own = (note: string) => reading.spelledCount(document, "metadata", "annotations", note);
  const ofRevision = (note: string) => reading.spelledCount(document, ...NOTES, note);
  const mode = reading.text(document, "metadata", "annotations", "run.googleapis.com/scalingMode");
  const manual = own("run.googleapis.com/manualInstanceCount");
  if (manual !== undefined && (mode === undefined || mode === "manual"))
    return { minReplicas: manual, maxReplicas: manual };
  const min = Math.max(
    own("run.googleapis.com/minScale") ?? 0,
    ofRevision("autoscaling.knative.dev/minScale") ?? 0,
  );
  const max = lowerOf(
    own("run.googleapis.com/maxScale"),
    ofRevision("autoscaling.knative.dev/maxScale"),
  );
  const isUnsaid = mode === "manual" || textAt(document, "kind") === "WorkerPool";
  return {
    minReplicas: isUnsaid ? undefined : min,
    maxReplicas: Math.max(max, min),
    replicasUnknown: isUnsaid
      ? `${name} does not say how many instances it runs: run.googleapis.com/manualInstanceCount in its metadata.annotations`
      : undefined,
  };
}

/** A Cloud Run `Service` or `WorkerPool`, or the `Job` that migrates. */
export const cloudRunUnit: UnitReader = (document, reading) => {
  if (!CLOUD_RUN_APIS.some((api) => isOfApi(document, api))) return undefined;
  const kind = textAt(document, "kind") ?? "";
  const name = nameOf(document);
  if (kind === "Job") {
    const containers = reading.list(document, ...POD, "template", "spec", "containers");
    const processes = containers.map((one) => processOf(one, reading));
    return isMigrationJob(cloudRunLabelOf(document, reading), processes)
      ? migrationUnit(reading.file, DeployTarget.CloudRun, name, containers[0])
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
    image: repositoryOf(container),
    role: roleOf(
      name,
      { label: cloudRunLabelOf(document, reading), run: processOf(container, reading).run },
      reading,
    ),
    ...instancesOf(document, name, reading),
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

/** The `stopTimeout` Fargate takes for a container that names none. */
const FARGATE_STOP_SECONDS = 30;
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

/** `stopTimeout`; Fargate takes 30 s for one not given, and on EC2 the agent of the host decides. */
function stopTimeoutOf(
  container: Parsed,
  name: string,
  fargate: boolean,
  reading: Reading,
): number | undefined {
  const given = reading.count(container, "stopTimeout");
  if (given !== undefined || fargate) return given ?? FARGATE_STOP_SECONDS;
  if (at(container, "stopTimeout") === undefined)
    reading.note(
      "deploy.grace-not-verified",
      DeploySeverity.Unverified,
      `${name} gives no stopTimeout, and off Fargate the setting of the host's agent decides it: set it`,
    );
  return undefined;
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
  const { words, run } = processOf(container, reading);
  if (isMigrationTask(label, words, run))
    return migrationUnit(reading.file, DeployTarget.Ecs, name, container);
  const min = reading.spelledCount(tagged, "tag", MIN_REPLICAS_LABEL);
  const most = reading.spelledCount(tagged, "tag", MAX_REPLICAS_LABEL);
  const fargate = reading.words(document, "requiresCompatibilities").includes("FARGATE");
  return {
    file: reading.file,
    target: DeployTarget.Ecs,
    name,
    kind: "TaskDefinition",
    image: repositoryOf(container),
    role: roleOf(name, { label, run }, reading),
    minReplicas: min ?? 1,
    maxReplicas: Math.max(most ?? 1, min ?? 1),
    replicasUnknown: [MIN_REPLICAS_LABEL, MAX_REPLICAS_LABEL].every((tag) => tags.has(tag))
      ? undefined
      : `how many tasks of ${name} run is its ECS service's to say: tag the definition ${MIN_REPLICAS_LABEL} and ${MAX_REPLICAS_LABEL}`,
    graceSeconds: stopTimeoutOf(container, name, fargate, reading),
    preStopSeconds: 0,
    liveness: healthCheckOf(container, reading),
    readiness: undefined,
    cpuAlwaysAllocated: undefined,
    fargate,
    storage: undefined,
  };
};
