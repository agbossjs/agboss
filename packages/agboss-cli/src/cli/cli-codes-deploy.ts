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
      "a workload gives an instance less time to stop than the pre-stop wait, the HTTP drain, shutdownTimeout and 10 s to exit: the platform kills it while it still holds a lease",
      "raise terminationGracePeriodSeconds / stopTimeout, or agboss deploy generate; --drain-timeout when serveAppHttp is given another drainTimeout",
    ],
    [
      "deploy.fargate-grace-above-platform-cap",
      "an ECS task definition asks Fargate for a stopTimeout over 120 s, the most it allows",
      "lower executionLimits.shutdownTimeout so that the drain + shutdownTimeout + 10 s fit 120 s",
    ],
    [
      "deploy.cloud-run-grace-exceeded",
      "the HTTP drain and shutdownTimeout are over 8 s together and Cloud Run stops an instance 10 s after SIGTERM",
      "lower executionLimits.shutdownTimeout (for the profile that deploys to Cloud Run) and the drainTimeout of serveAppHttp, told with --drain-timeout",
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
      "a manifest is not valid YAML 1.2 or JSON: a syntax error, a key given twice, an unknown tag, another version of YAML, or aliases expanded beyond the limit; nothing of the file is checked",
      "correct the file; render a template (Helm, Kustomize) before the check",
    ],
    [
      "deploy.field-unreadable",
      "a value of a manifest cannot be interpreted, so no rule can be proved with it: a quoted number or a placeholder for a count, a role that is none, containers that do not say which is the application",
      "write the value with the type the platform takes; name the application's container app",
    ],
    [
      "deploy.workload-not-checked",
      "a warning: containers, a kind of workload, a folder or an autoscaler's target that no rule was held to",
      "check it by hand, or give the manifest that holds it",
    ],
    [
      "deploy.pre-stop-not-timed",
      "a warning: a preStop hook that is not one sleep, whose time is not in the grace period the rule asks for",
      "add the longest it takes to terminationGracePeriodSeconds, or use lifecycle.preStop.sleep",
    ],
    [
      "deploy.probe-missing",
      "a workload has no liveness or no readiness probe (a warning for a worker, which no caller reaches)",
      "httpGet /livez for liveness, /readyz for readiness",
    ],
    [
      "deploy.probe-not-checked",
      "a warning: a probe that asks no HTTP path (exec, tcpSocket, grpc), so whether the application answers it is not known",
      "httpGet /livez or /readyz of the @agboss/core/http adapter",
    ],
    [
      "deploy.sqlite-without-volume",
      "the application stores in SQLite and its file is not on a persistent volume: a restart loses the executions, the leases and the fenced effects, and an effect already made can be made again",
      "a PersistentVolumeClaim mounted at the file's folder (agboss deploy generate writes it), or a shared database",
    ],
    [
      "deploy.sqlite-rolling-update",
      "the application stores in SQLite and its Deployment starts the new pod beside the old one at each update",
      "strategy.type: Recreate",
    ],
    [
      "deploy.sqlite-path-unknown",
      "a warning: the manifest mounts a persistent volume, but whether the SQLite file is on it is not known",
      "an absolute path in the driver, or the value of the variable that names it in the container's env",
    ],
    [
      "deploy.name-unusable",
      "the application's name makes no name of a platform's object: it needs a Latin letter first and 52 characters at most",
      "another @Application name",
    ],
    [
      "deploy.no-workload",
      "the path holds no workload that serves: no Deployment, StatefulSet, Cloud Run Service or WorkerPool, or ECS task definition",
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
