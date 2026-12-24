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
      "deploy.scale-to-zero-missing-store-trigger",
      "a workload that runs the background duties may be at zero and nothing wakes it: no KEDA trigger, only cpu, memory or cron, an autoscaler paused at zero, or a platform without KEDA",
      "a postgresql, mysql or mongodb trigger on the ScaledObject, or a minimum of at least 1",
    ],
    [
      "deploy.keda-threshold-mismatch",
      "a warning: the threshold of a KEDA trigger is not executionLimits.maxConcurrentSteps, the steps one instance runs, so instances are added too late or too early",
      "the threshold (prometheus), targetQueryValue (postgresql) or queryValue (mysql, mongodb) equal to maxConcurrentSteps",
    ],
    [
      "deploy.connection-budget-exceeded",
      "the pools of every replica at its most, and the migration's, reach the database's max_connections",
      "fewer replicas, a smaller pool, or a larger max_connections (--max-db-connections)",
    ],
    [
      "deploy.manifest-unreadable",
      "a manifest is not valid YAML 1.2 or JSON: a syntax error, a key given twice, an unknown tag, another version of YAML, or aliases expanded beyond the limit, or a file over 4 MiB; nothing of the file is checked",
      "correct the file; render a template (Helm, Kustomize) before the check",
    ],
    [
      "deploy.field-unreadable",
      "a value of a manifest cannot be interpreted, so no rule can be proved with it: a quoted number or a placeholder for a count, a role that is none, containers that do not say which is the application",
      "write the value with the type the platform takes; name the application's container app",
    ],
    [
      "deploy.probe-missing",
      "a workload has no liveness or no readiness probe (a warning for a worker, which no caller reaches)",
      "httpGet /livez for liveness, /readyz for readiness",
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
      "deploy.sqlite-path-relative",
      "the SQLite file is at a path relative to a working directory that is not known, so the volume may be mounted beside it",
      "an absolute path in the driver (/data/agboss.db), or a variable that names it; workingDir in a manifest of your own",
    ],
    [
      "deploy.container-not-checked",
      "a warning: a container of another image beside the application, which no rule was held to",
      "nothing, when it is a proxy or an agent; name the application's container app when it is the one",
    ],
    [
      "deploy.workload-left-out",
      "a warning: workloads that nothing says are the application's: no rule was held to them and their connections are not counted",
      "nothing, when they are another's; one that is the application's needs the label agboss.dev/role: <role>, or --workload <name>",
    ],
    [
      "deploy.kind-not-known",
      "a warning: objects of a kind agboss does not know, which hold no container and name no workload",
      "nothing; one that changes replicas or pods is for you to check",
    ],
    [
      "deploy.resource-not-given",
      "a warning: a kustomization lists files that are not among the manifests given, so they were not checked",
      "give the folder that holds them, or what kubectl kustomize prints",
    ],
    [
      "deploy.name-unusable",
      "the application's name makes no name of a platform's object: it needs a Latin letter first and 52 characters at most (41 for Cloud Run)",
      "another @Application name",
    ],
    [
      "deploy.no-workload",
      "the path holds no workload that serves: no Deployment, StatefulSet, Cloud Run Service or WorkerPool, or ECS task definition",
      "pass the folder or the file of the manifests",
    ],
  ]),
  ...of("unverified", [
    [
      "deploy.workload-not-checked",
      "containers, a kind of document, a folder or an autoscaler's target that no rule was held to: it may be an instance of the application, or change one",
      "check it by its own path, or give the manifest that holds it; a tool's own file (a kustomization, a patch, a chart's values) is rendered first",
    ],
    [
      "deploy.pre-stop-not-timed",
      "a preStop hook that is not one sleep: how long it takes, and so whether the grace period is enough, is not known",
      "lifecycle.preStop.sleep, whose time is counted",
    ],
    [
      "deploy.probe-not-checked",
      "a probe that asks no HTTP path (exec, tcpSocket, grpc), another host, or a port the container does not name: whether the application answers it is not known",
      "httpGet /livez or /readyz of the @agboss/core/http adapter, on a port of the container's ports",
    ],
    [
      "deploy.sqlite-path-unknown",
      "whether the SQLite file is on the persistent volume is not known: the manifest does not give the variable that names it, or a subPathExpr chooses the folder",
      "an absolute path in the driver, or the value of the variable that names it in the container's env",
    ],
    [
      "deploy.role-not-verified",
      "the role of a workload is not known: only its label says it, or its command is a script whose last process is not plain; it is held to the rules of every role",
      "--role <role> in the command or the arguments of the container",
    ],
    [
      "deploy.replicas-not-verified",
      "how many instances run is not in the manifests: a Deployment with no replicas and no autoscaler, an ECS definition without the tags of its count, a WorkerPool without its manual count",
      "spec.replicas or the autoscaler; the tags agboss.dev/min-replicas and agboss.dev/max-replicas (ECS); run.googleapis.com/manualInstanceCount (Cloud Run)",
    ],
    [
      "deploy.grace-not-verified",
      "an ECS definition off Fargate gives no stopTimeout, so the setting of the host's agent decides how long an instance has to stop",
      "stopTimeout in the container definition",
    ],
    [
      "deploy.wake-query-not-verified",
      "a workload that runs the background duties may be at zero, and whether its KEDA triggers see all the work that waits in the store is not checked",
      "a minimum of at least 1; the query agboss vouches for comes with #786",
    ],
    [
      "deploy.workload-not-recognised",
      "the manifests hold several workloads and nothing says which are the application's: none was checked",
      "the label agboss.dev/role: <role> on each of its workloads, or --workload <name>",
    ],
    [
      "deploy.workload-repeated",
      "a workload of one kind and name is in the manifests twice, in no namespace that tells the two apart",
      "metadata.namespace on each, or one environment at a time",
    ],
    [
      "deploy.scale-target-not-verified",
      "an autoscaler scales a workload of this name, and only one of the two says its namespace: its replicas were not applied",
      "metadata.namespace on both, or on neither",
    ],
    [
      "deploy.overrides-not-applied",
      "a kustomization that changes the manifests or takes a folder or an address, a HelmRelease or an Argo CD Application: the manifests are changed before they are applied: what was checked is not what will run",
      "render it (kubectl kustomize, helm template) and check what it prints",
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
