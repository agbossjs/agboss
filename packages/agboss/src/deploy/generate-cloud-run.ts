import { ExecutionRole } from "../app/execution-role.js";
import { DEPLOY_PORT, type DeployFacts } from "./deploy-model.js";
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

const probe = (path: string, period: number, threshold: number) => ({
  httpGet: { path, port: DEPLOY_PORT },
  periodSeconds: period,
  timeoutSeconds: PROBES.livenessTimeout,
  failureThreshold: threshold,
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
  const labels = { [ROLE_LABEL]: workload.role };
  if (workload.role === "migrate")
    return {
      path: "migration-job.yaml",
      content: yamlOf({
        apiVersion: "run.googleapis.com/v1",
        kind: "Job",
        metadata: { name: workload.name, labels },
        spec: {
          template: {
            spec: {
              template: {
                spec: {
                  containers: [{ image: request.image, command: [...MIGRATE_COMMAND] }],
                },
              },
            },
          },
        },
      }),
    };
  const throttled = workload.role === ExecutionRole.Ingress;
  return {
    path: `${workload.role}-service.yaml`,
    content: yamlOf({
      apiVersion: "serving.knative.dev/v1",
      kind: "Service",
      metadata: { name: workload.name, labels },
      spec: {
        template: {
          metadata: {
            annotations: {
              "autoscaling.knative.dev/minScale": String(workload.minReplicas),
              "autoscaling.knative.dev/maxScale": String(request.maxReplicas),
              "run.googleapis.com/cpu-throttling": String(throttled),
              [MAX_REPLICAS_LABEL]: String(request.maxReplicas),
            },
          },
          spec: {
            timeoutSeconds: 300,
            containers: [
              {
                image: request.image,
                args: workload.args.length === 0 ? undefined : [...workload.args],
                ports: [{ containerPort: DEPLOY_PORT }],
                startupProbe: probe(PROBES.readinessPath, PROBES.readinessPeriod, 12),
                livenessProbe: probe(
                  PROBES.livenessPath,
                  PROBES.livenessPeriod,
                  PROBES.livenessThreshold,
                ),
              },
            ],
          },
        },
      },
    }),
  };
}
