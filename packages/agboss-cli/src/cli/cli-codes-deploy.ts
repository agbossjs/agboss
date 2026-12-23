import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string])[],
): readonly CliCode[] => rows.map(([code, means, fix]) => ({ code, kind, means, fix }));

/** The failures of `agboss deploy generate | check` and `agboss check --deployment` (#1617). */
export const DEPLOY_CODES: readonly CliCode[] = [
  ...of("language", [
    [
      "deploy.grace-period-too-short",
      "a workload gives an instance less time to stop than the pre-stop wait, shutdownTimeout and 10 s to drain: the platform kills it while it still holds a lease",
      "raise terminationGracePeriodSeconds / stopTimeout, or agboss deploy generate",
    ],
    [
      "deploy.fargate-grace-above-platform-cap",
      "an ECS task definition asks Fargate for a stopTimeout over 120 s, the most it allows",
      "lower executionLimits.shutdownTimeout so that shutdownTimeout + 10 s fits 120 s",
    ],
    [
      "deploy.cloud-run-grace-exceeded",
      "shutdownTimeout is over 8 s and Cloud Run stops an instance 10 s after SIGTERM",
      "lower executionLimits.shutdownTimeout to 8 s or less, for the profile that deploys to Cloud Run",
    ],
    [
      "deploy.liveness-shorter-than-takeover",
      "a worker's liveness probe fails the instance in under the 60 s a lease takes to be taken over: a slow step is killed with its lease held",
      "period x failureThreshold of at least 60 s (generated: 10 s x 9)",
    ],
    [
      "deploy.probe-path-mismatch",
      "a probe asks a path the @agboss/core/http adapter does not answer",
      "/livez or /health/live for liveness, /readyz or /health/ready for readiness",
    ],
    [
      "deploy.sqlite-shared-across-pods",
      "the application stores in SQLite, a file of one instance, and the manifests run it on more than one pod",
      "one workload at one replica, or a database that is shared (PostgreSQL, MySQL, MongoDB)",
    ],
    [
      "deploy.request-billing-on-worker",
      "a Cloud Run workload that runs the background duties is billed by request: its CPU is throttled outside one",
      'run.googleapis.com/cpu-throttling: "false", or a WorkerPool',
    ],
    [
      "deploy.scale-to-zero-without-app-flag",
      "a workload that runs the background duties may scale to zero but @Application deployment.scaleToZero is not true",
      "set deployment.scaleToZero, or a minimum of at least 1",
    ],
    [
      "deploy.connection-budget-exceeded",
      "the pools of every replica at its most, and the migration's, reach the database's max_connections",
      "fewer replicas, a smaller pool, or a larger max_connections (--max-db-connections)",
    ],
    [
      "deploy.manifest-unreadable",
      "a manifest is not YAML of the subset agboss reads (block scalars, anchors and tags are not) or JSON",
      "write the manifest without them, or as JSON",
    ],
    [
      "deploy.no-workload",
      "the path holds no Deployment, Cloud Run Service or WorkerPool, or ECS task definition",
      "pass the folder or the file of the manifests",
    ],
  ]),
  ...of("usage", [
    [
      "deploy.path-not-found",
      "the manifests path given to agboss deploy check (or agboss check --deployment) does not exist",
      "pass a manifest file or a folder of them",
    ],
  ]),
  ...of("conflict", [
    [
      "deploy.output-exists",
      "a manifest already exists in the folder and differs from what is generated",
      "--force overwrites it",
    ],
  ]),
];
