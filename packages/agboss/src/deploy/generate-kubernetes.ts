import {
  DEPLOY_PORT,
  KUBERNETES_PRE_STOP_SECONDS,
  graceSecondsOf,
  type DeployFacts,
} from "./deploy-model.js";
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

function migrationJob(facts: DeployFacts, request: DeployRequest, workload: DeployWorkload) {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: workload.name, labels: { [ROLE_LABEL]: "migrate" } },
    spec: {
      backoffLimit: 0,
      template: {
        spec: {
          restartPolicy: "Never",
          containers: [{ name: "migrate", image: request.image, command: [...MIGRATE_COMMAND] }],
        },
      },
    },
  };
}

/** The Deployment of one workload, or the pre-rollout migration Job. */
export function writeKubernetes(
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
): GeneratedFile {
  if (workload.role === "migrate")
    return {
      path: "migration-job.yaml",
      content: yamlOf(migrationJob(facts, request, workload)),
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
      replicas: workload.minReplicas,
      selector: { matchLabels: labels },
      template: {
        metadata: { labels },
        spec: {
          terminationGracePeriodSeconds: graceSecondsOf(
            KUBERNETES_PRE_STOP_SECONDS,
            facts.shutdownTimeoutMs,
          ),
          containers: [
            {
              name: "app",
              image: request.image,
              args: workload.args.length === 0 ? undefined : [...workload.args],
              ports: [{ containerPort: DEPLOY_PORT }],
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
                preStop: { exec: { command: ["sleep", String(KUBERNETES_PRE_STOP_SECONDS)] } },
              },
            },
          ],
        },
      },
    },
  };
  return { path: `${workload.role}-deployment.yaml`, content: yamlOf(deployment) };
}
