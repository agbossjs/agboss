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
  /** A name of this release and of no other: ECS finds by it the migration that a script cut before left running. */
  readonly release: string;
  readonly workloads: readonly {
    readonly role: DeployRole;
    readonly name: string;
    readonly path: string;
  }[];
  /** Kubernetes: the files of the autoscaler, applied once what it scales is there. */
  readonly scalers?: readonly string[];
}

interface Steps {
  /** The migration, to its end: a line that fails ends the script. */
  readonly first: string;
  /** The workloads. */
  readonly then: string;
  /** What to do when the migration has failed, and when the wait was cut. */
  readonly failed: string;
  /** How the running instances are stopped, for a migration that cannot run beside them. */
  readonly stop: string;
}

const linesOf = (rollout: Rollout, line: (file: Rollout["workloads"][number]) => string): string =>
  rollout.workloads.map(line).join("\n");

/** A field that leaves the manifest goes back to its default when it is applied: one pod, until KEDA counts again. */
const REPLICAS_FIRST = `# once, when a Deployment that KEDA scales now was applied before with its own "replicas": take that line out first with
# kubectl apply edit-last-applied deployment/<name>, or this release sets it to one pod until KEDA scales it again`;

const REGISTER = (path: string): string =>
  `aws ecs register-task-definition --cli-input-json file://${path} \\
  --query taskDefinition.taskDefinitionArn --output text`;

/** The `$TASK` that runs the migration, or the end: a field of it, in a word. */
const taskField = (field: string): string =>
  `aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].${field}' --output text`;

const STEPS: Readonly<Record<DeployTarget, (rollout: Rollout) => Steps>> = {
  [DeployTarget.Kubernetes]: (rollout) => ({
    first: `kubectl apply -f migration-job.yaml
while true; do
  STATE=$(kubectl get job/${rollout.migration} -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type} {end}')
  case "$STATE" in
    *Complete*) break ;;
    *Failed*) echo "the migration has failed: no workload was applied" >&2; exit 1 ;;
  esac
  sleep 5
done`,
    then: [
      ...((rollout.scalers ?? []).length === 0 ? [] : [REPLICAS_FIRST]),
      ...[...rollout.workloads.map(({ path }) => path), ...(rollout.scalers ?? [])].map(
        (path) => `kubectl apply -f ${path}`,
      ),
    ].join("\n"),
    failed: `The Job tries its pod four times and has then \`Failed\`: the script ends at once, and the instances of the last release go on working. A migration
that takes long has not failed. The script waits for as long as it runs, and to stop the script does not stop the Job: start the script again and it
waits for the same Job. Look before you delete it, since that kills a migration that is running:

\`\`\`sh
kubectl describe job/${rollout.migration}
kubectl logs job/${rollout.migration}
\`\`\`

Only when its conditions say \`Failed\`: repair what the log says, delete the Job (a Job that has failed is not started again) and run the script again:

\`\`\`sh
kubectl delete job ${rollout.migration}
\`\`\`

\`kubectl apply -f .\` on the whole folder orders nothing: do not use it for a release that migrates.`,
    stop: `${linesOf(rollout, ({ name }) => `kubectl scale deployment/${name} --replicas=0`)}
${linesOf(rollout, ({ name }) => `kubectl rollout status deployment/${name}`)}
\`\`\`

An autoscaler starts them again: before that, pause a KEDA \`ScaledObject\` at none, and take the annotation off after the release:

\`\`\`sh
kubectl annotate scaledobject <name> autoscaling.keda.sh/paused-replicas=0 --overwrite`,
  }),
  [DeployTarget.CloudRun]: (rollout) => ({
    first: `gcloud run jobs replace migration-job.yaml --region "$REGION"
gcloud run jobs execute ${rollout.migration} --region "$REGION" --wait`,
    then: linesOf(rollout, ({ path }) => `gcloud run services replace ${path} --region "$REGION"`),
    failed: `\`gcloud run jobs execute --wait\` ends with an error, the script with it, and no service is replaced: the revisions of the last release go on
serving. It ends with an error too when the wait itself was cut, and then the execution goes on. Look before you start another:

\`\`\`sh
gcloud run jobs executions list --job ${rollout.migration} --region "$REGION"
\`\`\`

One that still runs: wait for it. One that has failed: read its log, repair it, and run the script again.`,
    stop: linesOf(
      rollout,
      ({ name }) => `gcloud run services update ${name} --region "$REGION" --scaling=0`,
    ),
  }),
  [DeployTarget.Ecs]: (rollout) => ({
    first: `# one that a script cut before left running, found by the name of this release
TASK=$(aws ecs list-tasks --cluster "$CLUSTER" --started-by ${rollout.release} --query 'taskArns[0]' --output text)
if [ -z "$TASK" ] || [ "$TASK" = None ]; then
  DEFINITION=$(${REGISTER("migration-task-definition.json")})
  TASK=$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$DEFINITION" --launch-type FARGATE \\
    --started-by ${rollout.release} --network-configuration "$NETWORK" --query 'tasks[0].taskArn' --output text)
fi
case "$TASK" in
  "" | None) echo "the migration did not start: no service was updated" >&2; exit 1 ;;
esac
echo "the migration is the task $TASK"
while true; do
  STATUS=$(${taskField("lastStatus")})
  case "$STATUS" in
    STOPPED) break ;;
    "" | None) echo "the task $TASK is not known any more: no service was updated" >&2; exit 1 ;;
  esac
  sleep 6
done
CODE=$(${taskField("containers[0].exitCode")})
if [ "$CODE" != 0 ]; then
  echo "the migration has failed (exit code $CODE): no service was updated" >&2
  exit 1
fi`,
    then: linesOf(
      rollout,
      ({ name, path }) => `DEFINITION=$(${REGISTER(path)})
aws ecs update-service --cluster "$CLUSTER" --service ${name} --task-definition "$DEFINITION"`,
    ),
    failed: `The migration is a task of the family \`${rollout.migration}\`. When it fails the script ends, no service is updated, and the tasks of the last release go on serving. With the exit code \`None\` the container never ran:
\`stoppedReason\` says why.

\`\`\`sh
aws ecs describe-tasks --cluster "$CLUSTER" --tasks <the ARN the script printed> --query 'tasks[0].[lastStatus,stoppedReason]'
\`\`\`

A migration that takes long has not failed: the script waits for as long as it runs. When the script was cut, the task goes on: run the
script again, and it waits for that one instead of starting a second. One that has failed: read its log, repair it and run the script again.`,
    stop: `${linesOf(rollout, ({ name }) => `aws ecs update-service --cluster "$CLUSTER" --service ${name} --desired-count 0`)}
aws ecs wait services-stable --cluster "$CLUSTER" --services ${rollout.workloads.map(({ name }) => name).join(" ")}`,
  }),
};

/** How the generated files are released: the order that keeps an instance from working on a database that is not migrated. */
export function writeRollout(rollout: Rollout): GeneratedFile {
  const { first, then, failed, stop } = STEPS[rollout.target](rollout);
  return {
    path: ROLLOUT_FILE,
    content: `# Releasing these manifests

Written by \`agboss deploy generate\`. The platform does not order the files: the order is in this script. Run it whole, in \`sh\`: it stops at the
first command that fails, so that no workload is applied over a migration that has not succeeded.

\`\`\`sh
(
set -eu

# 1. the migration, to its end
${first}

# 2. the workloads, now that it has succeeded
${then}
)
\`\`\`

The migration runs \`agboss db migrate --online-only\`, while the instances of the last release go on working. The image needs \`agboss\` (of
\`@agboss/cli\`) on its \`PATH\`, and the migration the settings of the database that the workloads have.

A release is told from the last one by its version and its image, as they are written here. A tag that was moved to another image, with the same
version, is the same release: a migration of it that still runs, or a Job that has succeeded, is taken for this one. Give every release a tag or
a digest of its own, and generate these files again.

An instance that starts too early does no work: a store of \`@agboss/postgres\`, \`@agboss/mysql\` or \`@agboss/mongodb\` checks its schema as the
application is built and refuses to start on one its build needs migrated, unless it is set to migrate on start.

## When the migration fails

${failed}

It is safe to run again: what was applied is not applied twice.

## When it cannot run beside the old instances

It then says \`db.stop-required\`. Stop them first:

\`\`\`sh
${stop}
\`\`\`

Then take \`--online-only\` out of the command of the migration's manifest and run the script again. An instance that was killed, and did not stop by itself, holds
its leases for up to 60 s: until they have ended the migration refuses again, so wait a minute and repeat it.
`,
  };
}
