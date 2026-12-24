import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  DEPLOY_PORT,
  KUBERNETES_PRE_STOP_SECONDS,
  graceSecondsOf,
  type DeployFacts,
  type SqliteFile,
} from "./deploy-model.js";
import { isScaledByKeda } from "./generate-keda.js";
import { MIGRATION_FIRST } from "./generate-rollout.js";
import { PROBES } from "./generate-probes.js";
import {
  MAX_REPLICAS_LABEL,
  MIGRATE_COMMAND,
  ROLE_LABEL,
  type DeployRequest,
  type DeployWorkload,
  type GeneratedFile,
} from "./generate-types.js";
import { yamlOf } from "./yaml-emit.js";

/** A Kubernetes object name: lower case letters, digits and dashes. */
export const kubernetesNameOf = (name: string): string =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const probe = (path: string, period: number, timeout: number, threshold: number) => ({
  httpGet: { path, port: DEPLOY_PORT },
  periodSeconds: period,
  timeoutSeconds: timeout,
  failureThreshold: threshold,
});

/** The most characters of an object's name that a pod's label holds too. */
const NAME_LENGTH = 63;
const DIGEST_LENGTH = 8;

/**
 * The migration Job's name, one for a release: a Job's pod template cannot change, so the Job of the last release would refuse the
 * image of this one. The version for the reader, and a digest of it and the image, since one version may be built twice.
 */
export function migrationNameOf(facts: DeployFacts, request: DeployRequest, name: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([facts.applicationVersion, request.image]))
    .digest("hex")
    .slice(0, DIGEST_LENGTH);
  const release = kubernetesNameOf(`${name}-${facts.applicationVersion}`);
  return `${kubernetesNameOf(release.slice(0, NAME_LENGTH - DIGEST_LENGTH - 1))}-${digest}`;
}

/** A finished Job is deleted after a day: each release leaves one. */
const JOB_TTL_SECONDS = 86_400;

/** How often a failed migration pod is tried again before the Job has failed. */
const MIGRATION_RETRIES = 3;

function migrationJob(facts: DeployFacts, request: DeployRequest, workload: DeployWorkload) {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: migrationNameOf(facts, request, workload.name),
      labels: { [ROLE_LABEL]: "migrate" },
    },
    spec: {
      // safe to run again: a migration that was applied is not applied twice
      backoffLimit: MIGRATION_RETRIES,
      ttlSecondsAfterFinished: JOB_TTL_SECONDS,
      template: {
        spec: {
          restartPolicy: "Never",
          containers: [{ name: "migrate", image: request.image, command: [...MIGRATE_COMMAND] }],
        },
      },
    },
  };
}

export const isSqlite = (facts: DeployFacts): boolean => facts.backend === "sqlite";

export const DATABASE_CLAIM_SIZE = "1Gi";
const VOLUME = "database";
const DEFAULT_MOUNT = "/data";

export const databaseClaimNameOf = (facts: DeployFacts): string =>
  `${kubernetesNameOf(facts.applicationName)}-database`;

/** Where the database's volume is mounted: the folder of the file's own path, else `/data`, and the variable that puts the file there. */
function databaseMountOf(file: SqliteFile | undefined) {
  const path = file !== undefined && "path" in file ? file.path : "";
  const folder = posix.dirname(path);
  const isOwnFolder = posix.isAbsolute(path) && folder !== "/";
  return {
    env:
      file !== undefined && "variable" in file
        ? [{ name: file.variable, value: `${DEFAULT_MOUNT}/agboss.db` }]
        : undefined,
    volumeMounts: [{ name: VOLUME, mountPath: isOwnFolder ? folder : DEFAULT_MOUNT }],
  };
}

/** The claim of a SQLite database: one node's disk, which the one pod of the application mounts. */
export const writeDatabaseClaim = (facts: DeployFacts): GeneratedFile => ({
  path: "database-volume-claim.yaml",
  content: yamlOf({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: databaseClaimNameOf(facts) },
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: DATABASE_CLAIM_SIZE } },
    },
  }),
});

const containerOf = (facts: DeployFacts, request: DeployRequest, workload: DeployWorkload) => ({
  name: "app",
  image: request.image,
  args: workload.args.length === 0 ? undefined : [...workload.args],
  ports: [{ containerPort: DEPLOY_PORT }],
  ...(isSqlite(facts) ? databaseMountOf(facts.sqliteFile) : {}),
  livenessProbe: probe(
    PROBES.livenessPath,
    PROBES.livenessPeriod,
    PROBES.livenessTimeout,
    PROBES.livenessThreshold,
  ),
  readinessProbe: probe(
    PROBES.readinessPath,
    PROBES.readinessPeriod,
    PROBES.livenessTimeout,
    PROBES.readinessThreshold,
  ),
  lifecycle: {
    // the kubelet's own sleep: an image may have no such program
    preStop: { sleep: { seconds: KUBERNETES_PRE_STOP_SECONDS } },
  },
});

/** The Deployment of one workload, or the pre-rollout migration Job. */
export function writeKubernetes(
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
): GeneratedFile {
  if (workload.role === "migrate")
    return {
      path: "migration-job.yaml",
      content: `${MIGRATION_FIRST}${yamlOf(migrationJob(facts, request, workload))}`,
    };
  const labels = {
    "app.kubernetes.io/name": kubernetesNameOf(facts.applicationName),
    [ROLE_LABEL]: workload.role,
  };
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: workload.name,
      labels,
      annotations: { [MAX_REPLICAS_LABEL]: String(request.maxReplicas) },
    },
    spec: {
      // KEDA sets them: a number here would undo its own at every apply
      replicas: isScaledByKeda(request, workload.role) ? undefined : workload.minReplicas,
      // the old pod gone before the new one opens its file
      strategy: isSqlite(facts) ? { type: "Recreate" } : undefined,
      selector: { matchLabels: labels },
      template: {
        metadata: { labels },
        spec: {
          terminationGracePeriodSeconds: graceSecondsOf(KUBERNETES_PRE_STOP_SECONDS, facts),
          containers: [containerOf(facts, request, workload)],
          volumes: isSqlite(facts)
            ? [
                {
                  name: VOLUME,
                  persistentVolumeClaim: { claimName: databaseClaimNameOf(facts) },
                },
              ]
            : undefined,
        },
      },
    },
  };
  return { path: `${workload.role}-deployment.yaml`, content: yamlOf(deployment) };
}
