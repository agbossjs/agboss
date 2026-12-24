/** What `agboss deploy check` could not establish (#1617, exit 10): each code, what it means and what settles it. */
export const UNVERIFIED_ROWS: readonly (readonly [string, string, string])[] = [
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
    "a workload that runs the background duties may be at zero, and none of its KEDA triggers asks the wake query of the application's driver (or one that does wakes nobody under some amount of work): whether they see all the work that waits in the store is not checked",
    "the trigger agboss deploy generate --keda writes, or a minimum of at least 1",
  ],
  [
    "deploy.workload-not-recognised",
    "the manifests hold several workloads and nothing says which are the application's: none was checked; or --workload names one that is not there",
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
];
