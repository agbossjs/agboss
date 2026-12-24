import { DEPLOY_PORT, graceSecondsOf, type DeployFacts } from "./deploy-model.js";
import { PROBES } from "./generate-probes.js";
import {
  MAX_REPLICAS_LABEL,
  MIN_REPLICAS_LABEL,
  MIGRATE_COMMAND,
  ROLE_LABEL,
  type DeployRequest,
  type DeployWorkload,
  type GeneratedFile,
} from "./generate-types.js";
import { jsonOf } from "./yaml-emit.js";

/** The Fargate task definition of one workload, or of the migration task. */
export function writeEcs(
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
): GeneratedFile {
  const isMigration = workload.role === "migrate";
  const health = {
    // node, which the image has to have: a slim or a distroless one has no curl, and a check that fails replaces a healthy task
    command: [
      "CMD",
      "node",
      "-e",
      `fetch('http://localhost:${String(DEPLOY_PORT)}${PROBES.livenessPath}').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`,
    ],
    interval: PROBES.livenessPeriod,
    timeout: PROBES.livenessTimeout,
    retries: PROBES.livenessThreshold,
    startPeriod: 30,
  };
  return {
    path: isMigration ? "migration-task-definition.json" : `${workload.role}-task-definition.json`,
    content: jsonOf({
      family: workload.name,
      requiresCompatibilities: ["FARGATE"],
      networkMode: "awsvpc",
      cpu: "512",
      memory: "1024",
      tags: [
        { key: ROLE_LABEL, value: workload.role },
        { key: MAX_REPLICAS_LABEL, value: String(request.maxReplicas) },
        { key: MIN_REPLICAS_LABEL, value: String(workload.minReplicas) },
      ],
      containerDefinitions: [
        {
          name: "app",
          image: request.image,
          essential: true,
          command: isMigration ? [...MIGRATE_COMMAND] : [...workload.args],
          portMappings: isMigration ? [] : [{ containerPort: DEPLOY_PORT }],
          stopTimeout: graceSecondsOf(0, facts),
          healthCheck: isMigration ? undefined : health,
        },
      ],
    }),
  };
}
