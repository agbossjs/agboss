import { DeployTarget, type DeployRole } from "./deploy-model.js";
import { ROLLOUT_FILE, type GeneratedFile } from "./generate-types.js";

/** The head of a migration's YAML: whoever opens it is told the order, and where the rest is. */
export const MIGRATION_FIRST = `# Run this and wait until it has succeeded BEFORE the workloads of this folder are applied: see ${ROLLOUT_FILE}.
`;

/** What the text of a rollout names: the files, and the platform's names of the migration and the workloads. */
export interface Rollout {
  readonly target: DeployTarget;
  /** The object of the migration: the Job, the Cloud Run job, the family of the task. */
  readonly migration: string;
  readonly workloads: readonly {
    readonly role: DeployRole;
    readonly name: string;
    readonly path: string;
  }[];
  /** Kubernetes: the files of the autoscaler, applied once what it scales is there. */
  readonly scalers?: readonly string[];
}

interface Steps {
  readonly first: string;
  readonly then: string;
  readonly failed: string;
}

const filesOf = (rollout: Rollout, line: (file: Rollout["workloads"][number]) => string): string =>
  rollout.workloads.map(line).join("\n");

const STEPS: Readonly<Record<DeployTarget, (rollout: Rollout) => Steps>> = {
  [DeployTarget.Kubernetes]: (rollout) => ({
    first: `kubectl apply -f migration-job.yaml
kubectl wait --for=condition=complete --timeout=15m job/${rollout.migration}`,
    then: [...rollout.workloads.map(({ path }) => path), ...(rollout.scalers ?? [])]
      .map((path) => `kubectl apply -f ${path}`)
      .join("\n"),
    failed: `\`kubectl wait\` ends with an error and nothing else is applied. The Job tries its pod again by itself a few times, then stays failed, and
applying the same file again changes nothing. Read why, repair it, delete the Job and start from the first step:

\`\`\`sh
kubectl logs job/${rollout.migration}
kubectl delete job ${rollout.migration}
\`\`\`

\`kubectl apply -f .\` on the whole folder orders nothing: do not use it for a release that migrates.`,
  }),
  [DeployTarget.CloudRun]: (rollout) => ({
    first: `gcloud run jobs replace migration-job.yaml --region "$REGION"
gcloud run jobs execute ${rollout.migration} --region "$REGION" --wait`,
    then: filesOf(rollout, ({ path }) => `gcloud run services replace ${path} --region "$REGION"`),
    failed: `\`gcloud run jobs execute --wait\` ends with an error and no service is replaced: the revisions of the last release go on serving. Read why, repair
it, and execute the job again:

\`\`\`sh
gcloud run jobs executions list --job ${rollout.migration} --region "$REGION"
\`\`\``,
  }),
  [DeployTarget.Ecs]: (rollout) => ({
    first: `aws ecs register-task-definition --cli-input-json file://migration-task-definition.json
TASK=$(aws ecs run-task --cluster "$CLUSTER" --task-definition ${rollout.migration} --launch-type FARGATE \\
  --network-configuration "$NETWORK" --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"
# a stopped task is not a migrated database: this must print 0
aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].containers[0].exitCode'`,
    then: filesOf(
      rollout,
      ({ name, path }) => `aws ecs register-task-definition --cli-input-json file://${path}
aws ecs update-service --cluster "$CLUSTER" --service ${name} --task-definition ${name}`,
    ),
    failed: `The exit code is not 0 (or there is none: the task did not start, and \`stoppedReason\` of \`describe-tasks\` says why). Do not update a
service: the tasks of the last release go on serving. Read the task's log, repair it, and run the task again.`,
  }),
};

/** How the generated files are released: the order that keeps an instance from working on a database that is not migrated. */
export function writeRollout(rollout: Rollout): GeneratedFile {
  const { first, then, failed } = STEPS[rollout.target](rollout);
  return {
    path: ROLLOUT_FILE,
    content: `# Releasing these manifests

Written by \`agboss deploy generate\`. The platform does not order the files: the order is in these steps.

## 1. The migration, to its end

\`\`\`sh
${first}
\`\`\`

It runs \`agboss db migrate --online-only\`, while the instances of the last release go on working. The image needs \`agboss\` (of \`@agboss/cli\`) on its
\`PATH\`, and the migration the settings of the database that the workloads have.

## 2. The workloads, when it has succeeded

\`\`\`sh
${then}
\`\`\`

An instance that starts too early does no work: a store of \`@agboss/postgres\` or \`@agboss/mongodb\` checks its schema as the application is built and
refuses to start on one its build needs migrated, unless it is set to migrate on start.

## When the migration fails

${failed}

It is safe to run again: what was applied is not applied twice. When it says that a migration cannot run beside the old instances
(\`db.stop-required\`), stop them first and run \`agboss db migrate\` without \`--online-only\`.
`,
  };
}
