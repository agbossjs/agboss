import { ExecutionRole } from "../app/execution-role.js";
import { DEPLOY_PORT, type DeployFacts } from "./deploy-model.js";
import { PROBES } from "./generate-probes.js";
import {
  CLOUD_RUN_ROLE_LABEL,
  MIGRATE_COMMAND,
  type DeployRequest,
  type DeployWorkload,
  type GeneratedFile,
} from "./generate-types.js";
import { MIGRATION_FIRST } from "./generate-rollout.js";
import { yamlOf } from "./yaml-emit.js";

const probe = (path: string, period: number, threshold: number) => ({
  httpGet: { path, port: DEPLOY_PORT },
  periodSeconds: period,
  timeoutSeconds: PROBES.livenessTimeout,
  failureThreshold: threshold,
});

const migrationJob = (request: DeployRequest, workload: DeployWorkload) => ({
  apiVersion: "run.googleapis.com/v1",
  kind: "Job",
  metadata: { name: workload.name, labels: { [CLOUD_RUN_ROLE_LABEL]: workload.role } },
  spec: {
    template: {
      spec: {
        template: {
          spec: { containers: [{ image: request.image, command: [...MIGRATE_COMMAND] }] },
        },
      },
    },
  },
});

const containerOf = (request: DeployRequest, workload: DeployWorkload) => ({
  image: request.image,
  args: workload.args.length === 0 ? undefined : [...workload.args],
  ports: [{ containerPort: DEPLOY_PORT }],
  startupProbe: probe(PROBES.readinessPath, PROBES.readinessPeriod, 12),
  livenessProbe: probe(PROBES.livenessPath, PROBES.livenessPeriod, PROBES.livenessThreshold),
});

/**
 * The Cloud Run Service of one workload, or the migration Job. An `ingress` is billed per request and may rest at zero;
 * every duty that runs outside a request (`all`, `worker`) keeps its CPU allocated.
 */
export function writeCloudRun(
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
): GeneratedFile {
  if (workload.role === "migrate")
    return {
      path: "migration-job.yaml",
      content: `${MIGRATION_FIRST}${yamlOf(migrationJob(request, workload))}`,
    };
  const isThrottled = workload.role === ExecutionRole.Ingress;
  return {
    path: `${workload.role}-service.yaml`,
    content: yamlOf({
      apiVersion: "serving.knative.dev/v1",
      kind: "Service",
      metadata: { name: workload.name, labels: { [CLOUD_RUN_ROLE_LABEL]: workload.role } },
      spec: {
        template: {
          metadata: {
            annotations: {
              "autoscaling.knative.dev/minScale": String(workload.minReplicas),
              "autoscaling.knative.dev/maxScale": String(request.maxReplicas),
              "run.googleapis.com/cpu-throttling": String(isThrottled),
            },
          },
          spec: { timeoutSeconds: 300, containers: [containerOf(request, workload)] },
        },
      },
    }),
  };
}
