# Deploying on Kubernetes

What AGBoss needs from the platform it runs on, what it does on each failure, what is left to
Kubernetes, PostgreSQL and the application, and the settings each platform needs — Kubernetes first,
then the platforms that run long-lived containers the same way (Amazon ECS, Google Cloud Run, Azure
Container Apps, HashiCorp Nomad, Fly.io, Railway, Render, plain VMs). Every guarantee named here is a
row of [Guarantees](Guarantees) and links the test that proves it; every platform limit cites the
platform's own documentation, read on 2026-11-02.

The worked deployment is agbossjs/agboss-examples
[`14-kubernetes-postgres-scaling`](https://github.com/agbossjs/agboss-examples/tree/main/14-kubernetes-postgres-scaling)
(#487): kind, PostgreSQL, KEDA, a backlog, a killed and a frozen worker, scale-in — verified from the
stores' state. The pages it builds on: [Several instances](Several-instances),
[Running on PostgreSQL](Running-on-PostgreSQL), [Metrics](Metrics), [Autoscaling](Autoscaling),
[Health checks](Health-checks), [Guarantees across processes](Guarantees-across-processes).

## What AGBoss needs from any platform

| # | Requirement | Why | The setting |
| --- | --- | --- | --- |
| **R1** | **A long-lived process with CPU between requests** | An instance renews each lease it holds every 7.5 s (a 30 s lease, not a setting), sweeps for orphaned trees every 30 s, and claims queued children while it has a free step slot. With no CPU outside a request none of that runs: its leases expire under it and nothing it queued is picked up. | Kubernetes: any Deployment. Cloud Run: instance-based billing. Lambda: impossible (below). |
| **R2** | **One shared transactional store per application, no shared disk** | Every instance reads and writes the same leases, trees, child queue, checkpoints and fenced effects; a fencing store checks its lease in its own transaction, so it lives in the lease store's database ([Guarantees](Guarantees) A2). SQLite on a `ReadWriteMany` volume, an NFS lock, or a file per pod is not a shared store. | `@agboss/postgres` ([Running on PostgreSQL](Running-on-PostgreSQL)), or MongoDB ([MongoDB](MongoDB)). |
| **R3** | **A SIGTERM grace of at least preStop + the HTTP drain + `shutdownTimeout` + a margin** | On SIGTERM `serveAppHttp`, when the instance serves HTTP, first drains its requests (`drainTimeout`, 10 s at most), then closes the app. Without it, `createApp` closes the app only with `handleSignals: true` (the default is `false`); with neither, your own handler must call `app.close()`, or the SIGTERM is a crash. In the stop readiness turns `Unhealthy`, running steps get `shutdownTimeout`, what still runs is handed over. A SIGKILL inside that window is a crash: recovered, but only after the lease expires, with the step run again. | `terminationGracePeriodSeconds`, ECS `stopTimeout`, Nomad `kill_timeout`, … ([the platforms](#kubernetes-like-platforms)). |
| **R4** | **Probes on `app.checkLiveness()` and `app.checkReadiness()`** | Readiness takes a stopping pod (and one whose stores do not answer) out of the endpoints — a pod with every step slot busy reports `isBusy` and `isReady: false` (its `status` unchanged), so a balancer that reads `isReady` skips it; liveness restarts a dead one. Liveness must outlast a short freeze: the lease keeps correctness while a pod is frozen, and a restart turns every GC pause into a crash. | `/health/live`, `/health/ready` ([Health checks](Health-checks)). |
| **R5** | **The database's clock slewed, never stepped; the hosts' clocks synchronized** | A lease's expiry is the database's time ([Guarantees](Guarantees) A3); a holder's fence counts on its own monotonic and wall clocks, within 1 s per 30 s of drift (A4). | NTP / chrony slewing on the database host (no `makestep` after start-up); the platform's time service. |
| **R6** | **A connection budget** | Each instance opens one pool. Pods × `poolSize` + the migration Job + a margin must stay under the database's `max_connections`, at the autoscaler's maximum. | `PostgresDriver({ poolSize })`, `maxReplicaCount`. |
| **R7** | **Optional: autoscaling on queued work** | The scale signal is the core's slot demand, the cluster gauges with `max`, the instance gauges with `sum` ([Metrics](Metrics), [Autoscaling](Autoscaling)). | KEDA, an HPA on prometheus-adapter, or the platform's own autoscaler on the same metric. |

## What happens on each failure, and who handles it

| Failure                                                     | What AGBoss does                                                                                                                                                                                                   | What the platform must do                                                           | What PostgreSQL must do                                       | What the application must do                                                                                                           | Proved by                                                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **SIGTERM** (scale-in, rollout, node drain)                 | readiness `Unhealthy`; no new execution; running steps get `shutdownTimeout`; what still runs is handed over (record stays `running`, lease released) and another pod continues it from its last checkpoint        | send SIGTERM to the process, wait the grace (R3), take the pod out of the endpoints | —                                                             | nothing                                                                                                                                | [scenarios](#proofs) 1, 1b, 6, 11; #487 scale-in                                                                                             |
| **SIGKILL, OOM kill, node lost**                            | nothing in the dead pod; its lease expires after ≤ 30 s, another pod's sweep (≤ 30 s) or a worker's reclaim takes the tree over at a higher token and runs the interrupted step again                              | replace the pod (a Deployment does)                                                 | keep what was committed                                       | make each external effect a fenced effect or an outbound call, so the step run again replays it                                        | [scenarios](#proofs) 2, 3, 3b; #487 "AC3 a killed worker"                                                                                    |
| **A frozen pod** (GC pause, SIGSTOP, a VM paused)           | its lease expires and another pod takes the tree over; when the pod resumes, its fence has expired: a step past its last check that reaches a fenced write is **refused** (`ExecutionError.Fenced`) and hands over | liveness tolerant of the freeze (R4)                                                | the lease check inside the write's transaction                | the same: writes inside the fenced effect                                                                                              | [scenarios](#proofs) 5, 5b, 5c, 5d, 12b, 13; #487 "AC5 zombie cannot write"                                                                  |
| **A network partition** (the pod loses the database)        | renewals fail; at its last confirmed renewal + 30 s − 1 s the pod stops its steps and writes nothing; another pod takes the trees over; when the database comes back the old pass does not continue                | —                                                                                   | —                                                             | —                                                                                                                                      | [scenarios](#proofs) 4, 8, 8b                                                                                                                |
| **A database outage** (all pods)                            | every pod stops its trees at its fence; readiness `Unhealthy` (the stores' `ping`); when the database is back, the sweep takes every orphaned tree over at a new token                                             | keep the pods (liveness does not depend on the database)                            | durability of what was committed; one primary; its clock (R5) | —                                                                                                                                      | [scenario](#proofs) 8b; [Running on PostgreSQL → What the guarantees assume](Running-on-PostgreSQL#what-the-guarantees-assume-of-postgresql) |
| **A crash after an external effect, before the checkpoint** | the new holder runs the step again; an idempotent write returns its stored result (`Replayed`), an outbound call recovers its pending intent with the other system and resends only when it never arrived          | —                                                                                   | —                                                             | an other system that deduplicates on `call.idempotencyKey` and can be asked what happened ([Payment gateways](Payment-gateways) G1–G6) | [scenarios](#proofs) 3, 3b, 9, 10; #487 "AC5 the replayed effect applied once"                                                               |
| **A real failure of a step** (an error, not a hand-over)    | the step fails; declared undos run, once, and only for a real failure — never because a lease was handed over                                                                                                      | —                                                                                   | —                                                             | declare `compensateWith` for what must be undone                                                                                       | [scenarios](#proofs) 12, 12b                                                                                                                 |

### Compensation is not crash recovery

A **crash** (SIGKILL, a frozen pod, a lost database) never undoes anything: the tree is taken over
and the interrupted step runs again — its idempotent writes replay, its outbound calls recover. An
**undo** runs only when a step really failed or the execution was cancelled, and once it is marked
done it never runs again on any instance ([Guarantees](Guarantees) P5, scenarios 12 and 12b). The
two are separate mechanisms: an application whose external effect is not fenced is not made safe by
declaring an undo for it ([Rollback](Rollback), [Cancellation and idempotency](Saga-And-Cancellation)).

## Who guarantees what

**AGBoss** (each with its assumptions: [Guarantees](Guarantees)):

- **P1 — one owner per tree**: at any moment at most one instance trusts a tree's lease, and no write
  is accepted under a superseded, released, finished or expired token;
- **P2 — one effect per business key**: `Idempotency.runOnce` runs its write once per step or business key;
- **P3 — one send per attempt**: an outbound call sends only after it claimed the attempt, while its lease holds;
- **P4 — no takeover of finished work**;
- **P5 — compensation only on real failure, once**.

**Kubernetes** (or the platform): run the process with CPU (R1); deliver SIGTERM and wait the grace
(R3); probe and restart (R4); replace a dead pod; schedule a new one when the autoscaler asks; route
only to ready pods; keep the hosts' clocks synchronized.

**PostgreSQL**: durability of what it acknowledged; one primary at a time; its clock slewed, never
stepped — a failover to a host whose clock differs is a step ([Guarantees](Guarantees) A3); enough
connections (R6). The stores' contracts and fault suite on PostgreSQL are agbossjs/postgres's CI.

**The application**: every write that must happen once inside `Idempotency.runOnce`, in the store's own
database ([Several instances → The fenced effect](Several-instances#the-fenced-effect-500)); every
call to another system through `Idempotency.sendOnce`, keyed by a business key, with a `recovery`
([Payments](Payments)); the other system deduplicating on the key; one idempotency secret (`@DatabaseStorage({ idempotencySecret })`, #825) shared by every
pod ([Guarantees](Guarantees) A8).

## Kubernetes

The settings #487 runs, and why each value.

```yaml
spec:
  terminationGracePeriodSeconds: 45 # > preStop 5 + shutdownTimeout 30 + margin (R3); + drainTimeout 10 with serveAppHttp
  containers:
    - name: worker
      resources:
        requests: { cpu: 200m, memory: 192Mi }
        limits: { cpu: 500m, memory: 256Mi }
      readinessProbe:
        httpGet: { path: /health/ready, port: http }
        periodSeconds: 5
        failureThreshold: 2 # out of the endpoints within 10 s of a stop or a freeze
      livenessProbe:
        httpGet: { path: /health/live, port: http }
        periodSeconds: 10
        timeoutSeconds: 2
        failureThreshold: 9 # 90 s: longer than a takeover (30 s lease + 30 s sweep)
      lifecycle:
        preStop:
          sleep: { seconds: 5 } # the kubelet's own, no program of the image (Kubernetes 1.30+); endpoints drop the pod before the app stops taking work
```

- **The stores**: every store of `@agboss/postgres`, migrated by a Job once, never on start from
  several pods at once ([Running on PostgreSQL → Migrations](Running-on-PostgreSQL#migrations)).
  When the upgrade changes a store schema, the Job runs **after the old pods are stopped**
  ([below](#upgrading-across-a-schema-change)).
- **PID 1**: run node under an init (`tini`) or make sure node is PID 1 and handles SIGTERM — it does
  with `createApp(App, { handleSignals: true })` or `serveAppHttp` (`createApp` alone takes no signal). An init also lets `kubectl exec … kill` reach node, which a PID 1 of a
  namespace ignores.
- **`maxConcurrentSteps`** is the pod's capacity, the autoscaler's target per pod (4 in #487). Size
  it to the pod's CPU and memory requests for the steps the application runs; a step waiting on a
  model or an API takes a slot but little CPU. With `IsolatedWorker` children size the memory for more processes than slots: up to
  `maxConcurrentSteps` at each depth of a tree, since one that waits for its children holds no slot but stays alive
  ([Several instances](Several-instances#an-instances-cap-on-steps-332)).
- **Autoscaling**: KEDA on the slot demand, `threshold` = `maxConcurrentSteps`; scale-in stabilized
  (300 s in production) and one pod at a time ([Autoscaling](Autoscaling)). To stop the autoscaler
  for maintenance, annotate the ScaledObject `autoscaling.keda.sh/paused-replicas: "<n>"`
  ([KEDA: pausing autoscaling](https://keda.sh/docs/latest/concepts/scaling-deployments/)).
- **A `PodDisruptionBudget`** with `maxUnavailable: 1` makes a node drain stop one pod at a time —
  each a SIGTERM with its grace, each recovered.
- **The pool**: `poolSize` × the autoscaler's maximum + the coordinator + the Job, under
  `max_connections` (R6).
- **Kubernetes' own termination**: SIGTERM to PID 1 after the preStop hook; the grace counts from the
  start of the preStop; SIGKILL when it ends (the default grace is 30 s, too short for the default
  `shutdownTimeout` of 25 s plus a preStop)
  ([Pod lifecycle → Termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/),
  [Probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/)).
- **EKS, AKS, k3s**: as above. **GKE Autopilot** caps `terminationGracePeriodSeconds` at 600 s, and
  at 15 s for a Spot Pod preempted (25 s during an upgrade drain): on Spot set `shutdownTimeout`
  below 10 s and treat a preemption as scenario 11
  ([Autopilot Spot Pods](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/autopilot-spot-pods),
  [Autopilot upgrades](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cluster-upgrades-autopilot)).

### An example run on kind

The blueprint [`14-kubernetes-postgres-scaling`](https://github.com/agbossjs/agboss-examples/tree/main/14-kubernetes-postgres-scaling)
runs this whole cycle on kind with its scripts `cluster:up` and `cluster:scenario`.
One recorded run (2026-11-04, the node capped at 3 CPU / 4 GB, `@agboss/core` `06c4bc1d`,
`@agboss/postgres` `3109b8c8`) passed its 15 checks in 290 s:

- **Scale-out**: 80 queued jobs took the workers from 1 to 4 in 25 s, through KEDA on the slot demand.
- **Kill** (`kill -9`, the pod deleted): its 4 leases were taken over by the other pods.
- **Freeze** (`SIGSTOP`): another pod took its job over at token 2 after 34 s. Back (`SIGCONT`),
  its write at token 1 was refused, and it was not restarted (liveness 10 s × 9). A zombie may
  instead stop at its own lease's end before it writes: no write at its token either way, the
  store's refusal being the backstop for the window its own fence does not see.
- **Kill before the write** (exit 137): never attempted. **Crash after the write**: replayed, one
  ledger entry.
- **Scale-in**: 3 workers to 1, 61 s after the demand fell to 0 (stabilization 30 s here).
- **The verification, from state**: 131 jobs, 0 duplicates, 0 inconsistent; the refusal, the replay and
  the never-attempted write each where expected.

The node stayed under 16 % of its CPU and 1.5 GiB with four workers. The blueprint's README has
the run step by step.

## Monitoring: generated rules and dashboard (#1612)

`agboss observability generate --out-dir ops/observability` writes an OpenTelemetry Collector configuration (OTLP in,
the AGBoss metrics only, a Prometheus endpoint out), Prometheus recording and alerting rules and a Grafana dashboard,
tailored to the application's workflows, providers, knowledge bases and channels. Commit them and run
`agboss observability check --dir ops/observability` in CI: it fails when a workflow, a provider or a metric changed
without regenerating, and when a rule sums an `agboss_cluster_*` gauge — those are read from the shared store and are
the same on every replica, so `sum` multiplies them by the replica count (use `max`). The alerts cover an
unattested build, a held execution older than 15 minutes, dead pause notices, an open circuit breaker, store call
timeouts, unknown model costs, failing workflows, soft-limit breaches, failing channel polls and the model spend rate.
See [Metrics](Metrics) and [CLI](CLI#observability-1612).

## Generated manifests and their check (#1617)

`agboss deploy generate --target <kubernetes|cloud-run|ecs> [--topology <unified|split>] [--with-api] --output deploy/` assembles the application (no key, no
store) and writes a manifest per workload — a Kubernetes `Deployment`, a Cloud Run `Service`, an ECS Fargate task definition — made of what
the application declares: `terminationGracePeriodSeconds` / `stopTimeout` = the pre-stop wait (5 s on Kubernetes, none elsewhere) + the
`drainTimeout` of `serveAppHttp` (10 s; `--drain-timeout` when the host gives another) + `shutdownTimeout` + 10 s to exit, liveness `/livez` every 10 s with 9 misses (90 s, longer than the 60 s a lease takes to be taken over),
readiness `/readyz` every 5 s with 2 misses — the paths [`@agboss/core/http`](Health-checks) answers. `unified` is one workload that runs
every duty; `split` is an `ingress` and a `worker` ([above](#an-ingress-and-a-worker-deployment-1614)) started with `--role ingress` /
`--role worker` — the image's entry point hands it to `createApp(App, { role })`. `--with-api` adds a third, `--role api`,
for callers that wait for the answer (`execute`, `resume`). On Cloud Run the ingress is billed by request and the
worker keeps its CPU. Unless the database is SQLite, a one-shot Job (or task) `agboss db migrate --online-only` is written to run before the
rollout ([ADR-0044](ADR-0044-Expand-contract-online-store-migrations)); the Kubernetes Job is named for its release (the version and a digest of
it and the image: a Job cannot be changed, so the last release's would refuse this one) and is deleted a day after it ran. The files are the same
bytes on every run. Yours to add: the containers' environment (the database's settings, the keys); a `securityContext` with an `fsGroup` when the image is
not run by root and writes a volume; `executionRoleArn` on ECS for a private image. The image needs an `ENTRYPOINT` that takes `--role`, since `args` replaces its
`CMD`, and `agboss` on its `PATH` for the migration.

**SQLite** is a file of one instance, and losing it loses the leases and the fenced effects: on Kubernetes the generator writes a
`PersistentVolumeClaim` (1 Gi, `ReadWriteOnce`), mounts it where the file is (the folder of an absolute path, or `/data` with the variable that names
the file set to `/data/agboss.db`) and sets `strategy.type: Recreate`; a relative path is refused, since the image's working directory is not known, and the folder of the file must hold nothing
of the image: the volume hides it. On Cloud Run and ECS it refuses.

`agboss deploy check <path>` — and `agboss check --deployment <path>`, beside the language's verdict — reads the manifests of a file or a
folder (YAML 1.2 or JSON; Kubernetes `Deployment`, `StatefulSet`, `Job`, `List`, `ScaledObject` and `HorizontalPodAutoscaler`, Cloud Run, ECS) and proves
them against the application, exit 3 with the code of what is wrong. Among several containers the application is the one named `app`, on port 8080, or
the only one with a probe. A value it cannot interpret is an error, and what it cannot check a verdict of its own — never a silent pass:

| Code | Rule |
| --- | --- |
| `deploy.grace-period-too-short` | R3: the grace is under pre-stop + `drainTimeout` + `shutdownTimeout` + 10 s |
| `deploy.fargate-grace-above-platform-cap` | R3: Fargate allows a `stopTimeout` of 120 s at most |
| `deploy.cloud-run-grace-exceeded` | R3: Cloud Run stops an instance 10 s after SIGTERM, so `drainTimeout` + `shutdownTimeout` are 8 s at most |
| `deploy.liveness-shorter-than-takeover` | R4: a `worker` / `all` liveness window under 60 s kills a slow step holding its lease |
| `deploy.probe-path-mismatch` | R4: a probe asks a path the adapter does not answer |
| `deploy.probe-missing` | R4: no liveness or readiness probe (a warning for a `worker`) |
| `deploy.sqlite-shared-across-pods` | R2: SQLite is one instance's file: one workload, one replica |
| `deploy.sqlite-without-volume` | R2: the SQLite file is on no persistent volume (the innermost mount that covers it decides), or on Cloud Run or ECS |
| `deploy.sqlite-rolling-update` | R2: a SQLite `Deployment` that is not `Recreate` runs two pods at each update |
| `deploy.request-billing-on-worker` | R1: a Cloud Run `worker` / `all` whose CPU is throttled outside a request |
| `deploy.scale-to-zero-without-app-flag` | a `worker` / `all` that may be at zero without `deployment.scaleToZero` |
| `deploy.scale-to-zero-missing-store-trigger` | a `worker` / `all` that may be at zero (`minReplicaCount`, `idleReplicaCount`) that nothing wakes: no KEDA trigger or only `cpu`, `memory` and `cron`, a `ScaledObject` paused at zero (`autoscaling.keda.sh/paused-replicas`), Cloud Run and ECS, which start nothing for work in a store |
| `deploy.keda-threshold-mismatch` (warning) | R7: a trigger's threshold is not `maxConcurrentSteps`, the steps one instance runs |
| `deploy.connection-budget-exceeded` | R6, with `--max-db-connections`: the replicas' pools at their most, with the migration's or those of the pods an update adds (`maxSurge`), reach `max_connections`; the extra instances of a Cloud Run or ECS rollout are not in a manifest: leave them a margin, and one for what a store opens beside its pool (the listener of PostgreSQL, one connection more for MySQL) |
| `deploy.manifest-unreadable`, `deploy.field-unreadable` | a file that is no valid YAML 1.2 or JSON (a key given twice too); a value that proves nothing (`replicas: "5"`, a placeholder) |
| `deploy.wake-query-missing` | `generate --keda` alone: the driver gives no wake query, or the target is not Kubernetes |
| `deploy.no-workload` | nothing that serves in the manifests: a migration Job alone is no deployment |
| `deploy.sqlite-path-relative` | R2: the SQLite path is relative and the manifest says no `workingDir` |

`check` answers `0` only for what it understood. When no rule is broken but the manifests leave open something a rule needs, it is **exit 10**,
`unverified` — neither a pass nor a broken rule, so a pipeline decides what it does with it:

| Code (exit 10) | What is not established |
| --- | --- |
| `deploy.role-not-verified` | the role is the `--role` of the process the command really runs (`sh -c "… && exec …"` read through); a label alone does not say it, a script with an expansion hides it. Held to the rules of every role |
| `deploy.replicas-not-verified` | asked when SQLite or `--max-db-connections` counts them: a `Deployment` with no `replicas` and no autoscaler, an ECS definition with no `agboss.dev/min-replicas` and `agboss.dev/max-replicas` tags, a `WorkerPool` with no manual count |
| `deploy.grace-not-verified`, `deploy.pre-stop-not-timed` | no `stopTimeout` off Fargate; a `preStop` that is not one sleep |
| `deploy.sqlite-path-unknown` | the variable that names the file has no value in the manifest, or a `subPathExpr` chooses the folder |
| `deploy.probe-not-checked` | a probe that is no `httpGet`, or asks another host or a port the container does not name |
| `deploy.wake-query-not-verified` | a worker may be at zero with any other trigger (its database, `prometheus`, `external`): whether it sees all the work that waits is not checked, unless one asks the wake query of the application's driver with no activation value above 0, which `generate --keda` writes. A minimum of 1 settles it too |
| `deploy.workload-not-recognised` | several workloads, and nothing says which are the application's: none was checked. Label them, or `--workload <name>`. Also a name in `--workload` that no workload has |
| `deploy.workload-left-out` | a `Deployment`, `StatefulSet`, Cloud Run service or ECS definition beside the application's that nothing says is another's — a worker of another image looks the same as a Redis. `agboss.dev/role: none` on it, once (the line to add is printed), or the application's own list in `--workload` |
| `deploy.scale-target-not-verified`, `deploy.workload-repeated` | an autoscaler and the workload of its name, of which one alone names a namespace; one name twice in no namespace that tells the two apart. `metadata.namespace`, or that of the kustomization that lists the file |
| `deploy.overrides-not-applied` | a kustomization with `replicas`, `patches`, `images`, `replacements`, `components`, `helmCharts`, `generators` or `transformers`, or that takes a folder or an address; a `HelmRelease`, an Argo CD `Application`: check what `kubectl kustomize` or `helm template` prints |
| `deploy.workload-not-checked` | another kind (`CronJob`, `DaemonSet`, an operator's) whose containers have the application's image, no image or a role; an unknown kind that names a workload; a folder; an autoscaler's target that is not there; a container beside the application with its image or a role |

Each of them says its file, why, and what settles it.

**Whose workloads.** The rules are held to the application's workloads and to no other's: those with an `agboss.dev/` label, annotation or tag (what `generate` writes),
one of our roles (`--role worker`; another program's `--role reader` is none) or `agboss db migrate` in the command, a name given in `--workload orders,prod/worker`, and those that run the image of one of these. When nothing of it is there, the only
workload is the application's, and so are several of one image. The others are left out, their connections too. A backup `CronJob`, what is labelled `agboss.dev/role: none` and all that a `--workload` list does not name are listed in one line
(`deploy.workload-left-out`, a warning); any other workload that keeps running — a Redis — is not verified until one of the two says so. `agboss.dev/role: none` also leaves out one that has the
application's image and is no instance; a role of ours in its command says the contrary, and is an error.

Warnings, exit 0: `deploy.kind-not-known` (an unknown kind with no container and no workload named, in one line), `deploy.resource-not-given` (a kustomization lists a file that is not there).
With no `--max-db-connections` a pass says that the connection budget was not checked (`connectionBudget` in `--json`).
A container of another image beside the application (a proxy) is a warning, `deploy.container-not-checked`, and exit 0.

**The migration comes first**, and no platform orders the files by itself: `generate` writes `ROLLOUT.md` beside them with the commands, and the YAML of the
migration says so in its first line.

| | Wait for the migration | Then | When it failed |
| --- | --- | --- | --- |
| Kubernetes | `kubectl apply -f migration-job.yaml`, then ask for its conditions until one is `Complete` or `Failed` (`kubectl wait` sees one of the two, and its timeout looks like a failure) | `kubectl apply -f` each Deployment (never the whole folder at once) | the Job tried its pod 4 times; `kubectl logs job/<name>`, repair, and only when it is `Failed` `kubectl delete job <name>`, start again |
| Cloud Run | `gcloud run jobs replace migration-job.yaml`, `gcloud run jobs execute <name> --wait` | `gcloud run services replace` each | nothing was replaced; `gcloud run jobs executions list --job <name>`: wait for one that still runs, else repair and execute again |
| ECS | `aws ecs run-task` with the revision just registered, ask for its `lastStatus` until it is `STOPPED` (`aws ecs wait` gives up after 10 minutes), and the container's `exitCode` must be `0` | `aws ecs update-service` each | the services were not updated; read the task's log, repair, run the script again: it finds by `--started-by <release>` a task of this release that still runs, and waits for it |

A release is its version and its image as written: a tag moved to another image, with the same version, is the same release, and its migration may be taken for done or for the one that still runs. Give every
release a tag or a digest of its own.

The commands are one script with `set -eu`: it stops at the first that fails, a migration that takes long is waited for, and none is started twice. When the migration cannot run beside the old
instances (`db.stop-required`), `ROLLOUT.md` says how to stop them (a KEDA `ScaledObject` is paused first, or it starts them again); one that was killed holds its leases for up to 60 s.

Should an instance start too early all the same, it does no work: the stores of `@agboss/postgres`, `@agboss/mysql` and `@agboss/mongodb` check their schema as the application is
built and refuse to start on one its build needs migrated (unless set to migrate on start). A migration is safe to run again: what was applied is not applied twice.

Cloud Run's grace is fixed, so no manifest can give the defaults (10 s of drain, 25 s of `shutdownTimeout`) time to run: `generate` writes the manifests
with a warning, and `check` fails until the application's own are lowered (a profile can lower `shutdownTimeout`) —
`agboss deploy check deploy/ --profile cloud-run --drain-timeout 3`.
`generate --keda` (Kubernetes) also writes the autoscaler of the workload that runs the background duties: a `ScaledObject` whose trigger asks the
application's own database, with the wake query of its driver ([below](#scaling-a-worker-pool-to-zero)), and a `TriggerAuthentication` that takes the connection
string from the Secret `<application>-database`, key `connection-string`. You make that Secret, for a user that may only read. The scaled `Deployment` names no
`replicas`: KEDA sets them. With `deployment.scaleToZero`, `--min-replicas 0` lets the pool rest at zero; an ingress and an api keep one replica. `check` knows the
driver's query, for this build or for none: any other one is `unverified`. Generated where the image's attested build manifest is, the query names that
build, so it does not count queued work pinned to another build, nor what this build refused: generate it again with every release and apply it with the
workloads. Run `check` in the same place. Anywhere else, and for an application with no attested build, the query names no build, with a warning: it wakes the pool for
the queued work of every build, and work this build refuses keeps the pool above zero. The query of a canary's build (`kedaWakeQueryOf(driver, { buildId })`) is not generated: write that `ScaledObject` yourself.
A `Deployment` that was applied with `replicas` before loses them at the first release with `--keda`: `kubectl apply` sets the field that is gone to its default, one pod, until KEDA scales
it again. Take the line out first, once: `kubectl apply edit-last-applied deployment/<name>`.

## Recommended production settings

| Setting | Value | Why |
| --- | --- | --- |
| The execution lease | 30 s, renewed every 7.5 s — fixed, not a setting | two renewals may fail before it expires |
| `@Application({ executionLimits: { shutdownTimeout } })` | 25 s (the default) to 30 s; below the platform's grace less the preStop | R3 |
| `terminationGracePeriodSeconds` | preStop + the `drainTimeout` of `serveAppHttp` + `shutdownTimeout` + 10 s (50 s for 5 + 10 + 25) | R3 |
| Readiness | every 5 s, 2 failures | a stopping pod leaves the endpoints within 10 s |
| Liveness | every 10 s, timeout 2 s, ≥ 7 failures (≥ 70 s) | R4: longer than a takeover |
| `maxConcurrentSteps` | the pod's capacity; the autoscaler's target per pod | [Autoscaling](Autoscaling) |
| `poolSize` | 5–10; pods × it < `max_connections` | R6 |
| `piiSecret`, `idempotencySecret` (`@DatabaseStorage`) | one `Secret` each, the same for every pod (#825: never one another, nor a provider's key) | [Guarantees](Guarantees) A8 |
| `runOnce({ ttl })` / `sendOnce({ ttl })` | per call, required; longer than any retry of the step | [Guarantees](Guarantees) A12 |
| `sendOnce({ timeout })` | per call, required; above the other system's own timeout | [Guarantees](Guarantees) A6 |
| `retention.auditLog` | 24 h (the default) | the audit log an operator and a verification read |
| `retention.executionRecords` | set, when anyone reads the history | `agboss executions export` |
| Scale-in | stabilization 300 s, one pod per minute | a lull does not kill pods about to get work |

### An ingress and a worker Deployment (#1614)

One build can run as two Deployments by the instance's **execution role** ([Several instances](Several-instances#roles-and-the-root-queue-1614),
[ADR-0045](ADR-0045-Execution-roles-and-durable-root-queue)): the same image, `createApp(App, { role })` read from an environment variable.

| Deployment                              | Role                    | Scales on                                                      | Does                                                                                           |
| --------------------------------------- | ----------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `ingress` (or a request-billed service) | `ExecutionRole.Ingress` | requests (HPA on CPU, or to zero)                              | `app.enqueue` / `app.enqueueResume` answer in milliseconds; no lease, no loop, no liveness row |
| `api` (optional)                        | `ExecutionRole.Api`     | requests                                                       | foreground `app.execute` / `app.resume`; no background claim, sweep or timer                   |
| `worker`                                | `ExecutionRole.Worker`  | `max(agboss_cluster_roots_queued)` + [the demand](Autoscaling) | claims queued children, then queued roots; the sweep; the pause timers                         |

All of them share the same `@DatabaseStorage` (the queue, the leases and the records are in it: PostgreSQL, not a file). An ingress that is
frozen between requests loses nothing: the root is in the database before the request is answered. Probe the ingress with
`app.checkLiveness()` as any pod: it reports `Healthy` without `recovery-loop` and `pause-timers`. The worker's liveness window stays above a
takeover (R4). The same shape works on Cloud Run (the ingress as a request-billed service, the worker as an instance-billed one with a
minimum of one instance, or scaled on the queue gauges) and for a Lambda or Cloud Run function that is only a thin front calling
`app.enqueue`: see [below](#not-the-runtime-aws-lambda-cloud-functions).

## Kubernetes-like platforms

The requirements are the same on every platform; what changes is where each one is set and what a
platform cannot give. Each limit below cites the platform's documentation (read 2026-11-02).

### Amazon ECS (Fargate or EC2)

- **Provides**: long-lived tasks (R1); SIGTERM then SIGKILL after the container's `stopTimeout`;
  container health checks and target-group health checks; Service Auto Scaling with target tracking
  on a custom CloudWatch metric, metric math included.
- **Checklist**:
  - `stopTimeout`: preStop-equivalent + `shutdownTimeout` + margin. On **Fargate** the default is
    30 s and the maximum **120 s** ("the max stop timeout value is 120 seconds"); on EC2 it falls
    back to the agent's `ECS_CONTAINER_STOP_TIMEOUT`, then 30 s
    ([ContainerDefinition](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html),
    [StopTask](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_StopTask.html)).
  - The container `healthCheck` on `/health/live` (interval 5–300 s, retries 1–10, `startPeriod`)
    ([task definition parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html));
    the ALB target group on `/health/ready`, and its deregistration delay (default **300 s**) brought
    down to the grace
    ([health checks](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/target-group-health-checks.html),
    [attributes](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html)).
  - Autoscaling: the slot demand through ADOT → CloudWatch EMF, target tracking with metric math
    ([metric math](https://docs.aws.amazon.com/autoscaling/application/userguide/application-auto-scaling-target-tracking-metric-math.html);
    the recipe: [Autoscaling → Amazon ECS](Autoscaling#amazon-ecs--cloudwatch)).
  - Clocks: Fargate reports its clock against the Amazon Time Sync Service
    (`ClockErrorBound`, `ClockSynchronizationStatus`,
    [task metadata v4](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-metadata-endpoint-v4-fargate-response.html)).
- **Holds**: P1–P5 with every requirement met. **Does not hold**: a `shutdownTimeout` above 120 s on
  Fargate (the task is killed mid-drain: scenario 11b — recovered, not drained).

### Google Cloud Run

- **Services** scale on requests and CPU: with **request-based billing** a service has CPU only while
  it handles a request ("CPU is only allocated during request processing"), so R1 fails — leases
  expire between requests and nothing queued is claimed. With **instance-based billing** (formerly
  "CPU always allocated") CPU is there for the instance's whole life
  ([billing settings](https://docs.cloud.google.com/run/docs/configuring/billing-settings)).
- **SIGTERM grace: 10 s**, fixed, for services, worker pools and jobs
  ([container contract](https://docs.cloud.google.com/run/docs/container-contract)). So
  `shutdownTimeout` must stay **below 10 s** (scenario 11: the pod hands over and exits in time;
  11b shows what a longer one costs).
- **Scale-to-zero**: an idle instance may be shut down at any time, even one kept by `min-instances`;
  with zero instances nothing renews, sweeps or claims — an orphaned tree waits until an instance
  starts ([container contract](https://docs.cloud.google.com/run/docs/container-contract),
  [instance autoscaling](https://docs.cloud.google.com/run/docs/about-instance-autoscaling)).
- **Worker pools** — "a Cloud Run resource specifically designed for performing continuous background
  work", **generally available since 2026-04-14**: CPU always allocated, no URL, no autoscaling of
  their own; scaled by hand or by CREMA (KEDA-based)
  ([worker pools](https://docs.cloud.google.com/run/docs/deploy-worker-pools),
  [release notes](https://docs.cloud.google.com/run/docs/release-notes),
  [manual scaling](https://docs.cloud.google.com/run/docs/configuring/workerpools/manual-scaling),
  [CREMA](https://docs.cloud.google.com/run/docs/configuring/workerpools/crema-autoscaling)).
- **Probes**: startup, liveness and readiness on HTTP
  ([health checks](https://docs.cloud.google.com/run/docs/configuring/healthchecks)).
- **Checklist**: workers as a **worker pool** (or a service with instance-based billing and
  `min-instances ≥ 1`); `shutdownTimeout` ≤ 8 s; liveness on `/health/live`; the batch API as a
  service that only starts executions; autoscaling of the pool through CREMA on the slot demand
  ([Autoscaling → Cloud Run](Autoscaling#google-cloud-run--cloud-monitoring)).
- **Holds**: P1–P5 on worker pools, and on services with instance-based billing and `min-instances ≥ 1`.
  **Does not hold**: a service on request-based billing or scaled to zero — leases expire between
  requests, recovery waits for traffic; a `shutdownTimeout` above 10 s — every scale-in is a crash.

### Azure Container Apps

- **Provides**: long-lived replicas; SIGTERM then SIGKILL after the termination grace (default 30 s,
  `terminationGracePeriodSeconds` in the template); startup, liveness and readiness probes on HTTP or
  TCP; built-in KEDA scale rules, including any ScaledObject-based KEDA scaler
  ([application lifecycle](https://learn.microsoft.com/en-us/azure/container-apps/application-lifecycle-management),
  [create or update](https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/container-apps/create-or-update),
  [health probes](https://learn.microsoft.com/en-us/azure/container-apps/health-probes),
  [scaling](https://learn.microsoft.com/en-us/azure/container-apps/scale-app)).
- **Missing by default**: `minReplicas` is **0** — an app scales to zero, and one without ingress
  "has no way of starting back up" ([scaling](https://learn.microsoft.com/en-us/azure/container-apps/scale-app)).
- **Checklist**: `minReplicas ≥ 1`; `terminationGracePeriodSeconds` ≥ preStop + `shutdownTimeout` +
  margin (its maximum is not stated in the documentation we read: keep the 45 s of #487); probes on
  `/health/live` and `/health/ready`; a custom `prometheus` scale rule on the slot demand
  ([Autoscaling → Container Apps](Autoscaling#azure-container-apps--keda)).
- **Holds**: P1–P5 with `minReplicas ≥ 1`. **Does not hold**: scale-to-zero (as on Cloud Run).

### HashiCorp Nomad

- **Provides**: long-lived tasks; `kill_signal` then SIGKILL after `kill_timeout`; `shutdown_delay`
  between deregistering the service and the signal (the preStop); service checks over HTTP and
  `check_restart`; the Nomad Autoscaler with its Prometheus APM plugin
  ([task](https://developer.hashicorp.com/nomad/docs/job-specification/task),
  [service](https://developer.hashicorp.com/nomad/docs/job-specification/service),
  [check_restart](https://developer.hashicorp.com/nomad/docs/job-specification/check_restart),
  [Prometheus APM](https://developer.hashicorp.com/nomad/tools/autoscaling/plugins/apm/prometheus)).
- **Defaults to change**: `kill_timeout` is **5 s**, capped by the client's `max_kill_timeout`
  (default **30 s**); `kill_signal` is **SIGINT** for the exec, raw_exec and java drivers
  ([client](https://developer.hashicorp.com/nomad/docs/configuration/client)).
- **Checklist**: `kill_signal = "SIGTERM"` (AGBoss closes on SIGINT too, but say what you mean);
  `kill_timeout = "45s"` and the clients' `max_kill_timeout` raised above it; `shutdown_delay = "5s"`;
  an HTTP check on `/health/ready`, a `check_restart` with a `grace` and a `limit` wider than a takeover.
- **Holds**: P1–P5 with the timeouts raised. **Does not hold**: the defaults — a 5 s kill makes every
  stop a crash.

### Fly.io, Railway, Render, plain VMs

| Platform              | The one setting it needs                                                                                                                                                                                         | Source                                                                                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Fly.io** (Machines) | `kill_signal = "SIGTERM"` and `kill_timeout` ≥ `shutdownTimeout` + margin (default 5 s, max 300 s); `auto_stop_machines = "off"` or `min_machines_running ≥ 1` for workers                                       | [fly.toml reference](https://docs.fly.io/reference/configuration)                                                                                                                                                                                                      |
| **Railway**           | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` ≥ `shutdownTimeout` + margin (the default is **0 s**: an immediate SIGKILL); serverless (sleeping) off for workers; its health check runs only at deploy, not continuously | [deployments](https://docs.railway.com/reference/deployments), [health checks](https://docs.railway.com/reference/healthchecks), [serverless](https://docs.railway.com/reference/app-sleeping)                                                                         |
| **Render**            | `maxShutdownDelaySeconds` ≥ `shutdownTimeout` + margin (default 30 s, max 300 s); workers as background workers                                                                                                  | [deploys](https://render.com/docs/deploys), [background workers](https://render.com/docs/background-workers), [health checks](https://render.com/docs/health-checks)                                                                                                   |
| **A VM** (systemd)    | `TimeoutStopSec=` ≥ `shutdownTimeout` + margin (default 90 s), `KillSignal=SIGTERM` (the default); chrony slewing, no `makestep` beyond start-up                                                                 | [systemd-system.conf](https://www.freedesktop.org/software/systemd/man/latest/systemd-system.conf.html), [systemd.kill](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html), [chrony.conf](https://chrony-project.org/doc/4.6/chrony.conf.html) |

### Not the runtime: AWS Lambda, Cloud Functions

A function is frozen when its handler returns ("After the invocation completes, the execution
environment is frozen") and its invocation is bounded (Lambda: at most 900 s; Cloud Run functions:
60 min for HTTP, 540 s for events)
([Lambda runtime environment](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html),
[Lambda timeout](https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html),
[Cloud Run functions quotas](https://docs.cloud.google.com/functions/quotas)). Nothing renews a
lease between invocations, nothing sweeps, nothing claims queued children (R1): a tree started there
is a frozen pod by design. A function works only as a thin front: an `ExecutionRole.Ingress` instance
calls `app.enqueue` (#1614), which writes the root into the database and returns, or it starts an
execution on a worker's API and returns. P1–P5 then hold on the workers;
none of them is a property of the function.

## Scaling a worker pool to zero

At zero pods nobody sweeps: a pause expires, a root is handed over and nothing happens. The autoscaler has to ask the
database itself whether work needs a worker (#786).

`app.readClusterDemand()` gives that answer to any live instance, an `Ingress` front included:

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare function startAWorker(): Promise<void>;
-->

```ts
const demand = await app.readClusterDemand();
if (demand.totalWakeDemand > 0) await startAWorker();
```

It counts what a worker started now would move, by source: running roots and children no live instance holds, queued ones,
pauses due now (an expiry, a reminder, a poll, an answer nobody took), notices to deliver, a due action of a
[hold policy](Held-executions) (a notice, a timed cancel, the end of a `minHoldAge`), the [schedules](Schedules) with a due
slot, unfinished erasures and an operator's
cancel, stop or unpause that died half-way. An execution an operator paused at work counts until a worker has written that it
rests. It leaves out what rests: a pause whose deadline is ahead, a held execution that waits for an operator, one that rests
paused, a queued shadow of an experiment. What a live worker holds is not
in it either: `0` says that an empty pool may stay empty, not that a busy one may stop.

With no instance left, KEDA asks the database. `kedaWakeQueryOf(driver)` returns the query of your store package's driver;
a driver that has none is refused, and its pool keeps `minReplicaCount: 1`. On PostgreSQL:

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: agboss-worker
spec:
  scaleTargetRef:
    name: agboss-worker
  minReplicaCount: 0
  maxReplicaCount: 10
  cooldownPeriod: 300
  triggers:
    - type: postgresql
      metadata:
        query: "<the query of kedaWakeQueryOf(driver)>"
        targetQueryValue: "4" # the worker's maxConcurrentSteps
      authenticationRef:
        name: agboss-worker-database
```

- **The query counts every running execution that may move, held by a worker or not.** A busy pool therefore never
  reads 0, and KEDA does not stop a worker under the work it holds.
- **It reads the database only.** With a cluster lease store (`@ClusterStorage`) it cannot see which leases are live. That
  costs a pod that stays a little longer, never work that is missed.
- **A due schedule wakes the pool of the primary build, never a canary's.** It counts until a worker decided on its slot, and
  then the queued execution counts. The autoscaler's poll and the start of a pod come before the look, so give the schedule a
  `misfireGrace` above their sum, 2 minutes or more. A slot that `BufferOne` keeps waits for its execution to end. When that
  end comes from an instance that is no worker (a cancel of a paused execution), the slot is started with the next thing that
  wakes the pool, the schedule's next slot at the latest.
- **What the demand does not count**: the clean-up of expired records and files. It waits for the next worker. If yours must
  run on time, keep one replica.
- **A held execution is lifted by the build that can continue it** only while that build runs. A new build deployed at zero
  replicas starts for nobody's hold: start one worker after such a deployment.
- **One ScaledObject per pool.** Give the primary pool's query its build,
  `kedaWakeQueryOf(driver, { primaryBuildId, application })`: it counts the queued roots pinned to that build or to none, and the
  due schedules of the application of that name; without the name, those of every application on the database. The pool of a
  canary asks with `{ buildId }` and sees only its own. With neither, every queued root counts, and a pool may start for one it
  cannot take.
- **A queued root pinned to a build with no worker wakes no other build's pool.** `agboss.cluster.roots.unclaimable` counts such
  roots by `state`: `offline` (a registered build at zero, its own pool is woken) or `unregistered` (no such build: nobody takes
  it, and the log warns `roots.pinned-build-unregistered`). Alert on `unregistered`.
- **Work a worker refused does not keep its pool awake.** After a rollback, a run that a newer build took last cannot go on:
  the older build's pool rests, the newer build's is asked for it. What failed is tried again after 1 minute (an erasure
  after 5), then after a wait that doubles up to 1 hour. An answer or `app.enqueueResume` for an execution whose last attempt
  failed does not shorten that wait: at zero pods it goes on with the next attempt. On a store that two applications share, work
  one of them does not know, or has no key for, rests for its own pool only. An
  owner's or a tenant's erasure that holds an execution of the other application wakes that application's pool to end it, and is
  itself finished at its next attempt, up to 1 hour later. `agboss.cluster.work.refused` counts such work by `kind` and `reason`. Alert on it when it stays:
  `incompatible` or `unknown` means that a build is missing, `blocked` that a key or an undo is.

## Known limitations

- **The lease is not a setting** (30 s, renewed every 7.5 s): recovery after a crash takes up to the
  lease plus a sweep (≤ 60 s).
- **A pod frozen past its liveness window is restarted**: still correct (its leases were taken over),
  but its in-memory work is lost; size liveness above a takeover.
- **At zero instances nothing recovers, expires or claims** until one starts. Scale a pool to zero only on the wake
  demand ([below](#scaling-a-worker-pool-to-zero)).
- **Every instance of the roles `All` and `Worker` claims children** (a "coordinator" of these roles
  claims too); the autoscaler's demand counts its slots. `Ingress` and `Api` instances claim nothing
  in the background.
- **A single database**: one primary at a time, its clock the leases' clock; a failover to a host
  whose clock differs is a step (A3).

## Proofs

The fault suite (#484, `faultSuite`) runs these scenarios on real processes — SIGTERM, SIGKILL,
SIGSTOP / SIGCONT, a cut database — in the core on SQLite
([`packages/agboss/tests/faults/`](https://github.com/agbossjs/agboss/tree/main/packages/agboss/tests/faults))
and on PostgreSQL in agbossjs/postgres
([`tests/faults/`](https://github.com/agbossjs/postgres/tree/main/tests/faults)); the scenarios are
[`packages/agboss/src/testing/faults/scenarios/`](https://github.com/agbossjs/agboss/tree/main/packages/agboss/src/testing/faults/scenarios):

| #         | Scenario                                                                                             | File                                                                                                                                                                                                                                                                           |
| --------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1, 1b     | SIGTERM during a step: drained there; with a shorter `shutdownTimeout`, handed over                  | [`s01-sigterm.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s01-sigterm.ts)                                                                                                                                                   |
| 2         | SIGKILL mid-step: taken over from the last checkpoint                                                | [`s02-kill.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s02-kill.ts)                                                                                                                                                         |
| 3, 3b     | a crash after the effect committed (and after the gateway answered), before the checkpoint: replayed | [`s03-crash-after-effect.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s03-crash-after-effect.ts)                                                                                                                             |
| 4         | a lease expires (renewals stall): the step stops, another pod takes over                             | [`s04-lease-expiry.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s04-lease-expiry.ts)                                                                                                                                         |
| 5, 5b, 5c | a frozen pod comes back: its stale write refused                                                     | [`s05-zombie.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s05-zombie.ts)                                                                                                                                                     |
| 5d        | a zombie between its payment's intent and its send: recovered, paid once                             | [`s05d-recorded-not-sent.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s05d-recorded-not-sent.ts)                                                                                                                             |
| 6, 6b     | scale-down while children run; a frozen ask for a finished child's lease                             | [`s06-children.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s06-children.ts)                                                                                                                                                 |
| 7         | a new pod joins and claims the queued child                                                          | [`s07-new-pod.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s07-new-pod.ts)                                                                                                                                                   |
| 8, 8b     | a pod loses its database; the database comes back after the lease expired                            | [`s08-database-loss.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s08-database-loss.ts)                                                                                                                                       |
| 9, 10     | a crash after sending, before the answer: recovered; one order, two executions: one payment          | [`s09-s10-gateway.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s09-s10-gateway.ts)                                                                                                                                           |
| 11, 11b   | a 10 s grace: `shutdownTimeout` below it hands over in time; above it, killed mid-drain, recovered   | [`s11-short-grace.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s11-short-grace.ts)                                                                                                                                           |
| 12, 12b   | a real failure undoes once, across a kill; a marked undo never again                                 | [`s12-real-failure.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s12-real-failure.ts), [`s12b-marked-undo.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s12b-marked-undo.ts) |
| 13        | a pod's clock ten leases ahead or behind                                                             | [`s13-clock-skew.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/src/testing/faults/scenarios/s13-clock-skew.ts)                                                                                                                                             |
| #487      | the whole cycle on kind and PostgreSQL, verified from state                                          | [`scenario.mjs`](https://github.com/agbossjs/agboss-examples/blob/main/14-kubernetes-postgres-scaling/scripts/cluster/scenario.mjs), [`verify.ts`](https://github.com/agbossjs/agboss-examples/blob/main/14-kubernetes-postgres-scaling/src/verification/verify.ts)            |

## Upgrading across a schema change

Each step of a store's schema is `online-safe` or `stop-required` ([ADR-0044](ADR-0044-Expand-contract-online-store-migrations)).
An upgrade with only `online-safe` steps is a rolling update. One with a `stop-required` step (PostgreSQL, MySQL, MongoDB, SQLite;
[0.1.3 to 0.1.4](Upgrading-to-0.1.4) is one in every store) is **stop → migrate → deploy**, not a rolling update. A Helm
`pre-upgrade` hook and an Argo CD `PreSync` Job run the migration while the old Deployment's pods are
still serving, and the rolling update then runs old and new pods together; an old pod writes in the old
shape (a pause without its channel, a lease under a renamed column, no notice for a pause it closes, a
fence that never sees a cancel). Do this instead:

```sh
kubectl scale deployment/agboss --replicas=0 && kubectl wait --for=delete pod -l app=agboss --timeout=120s
kubectl apply -f migrate-job.yaml && kubectl wait --for=condition=complete job/agboss-migrate --timeout=300s
kubectl apply -f deployment.yaml   # the new image, replicas: N
```

With Helm, run the Job as a release of its own (or a pipeline step) between a scale-to-zero and the
chart's upgrade; with Argo CD, a sync wave that sets the replicas to zero before the migration Job.
`agboss db check --online-only` (#1624) is the hook's gate: it exits 0 when every pending step is `online-safe` — the previous
build can run beside the migration — and 6 when one needs the instances stopped (`db.stop-required`) or the driver cannot
inspect its schema (`db.uninspectable`), so the pipeline picks
stop → migrate → deploy or a rolling upgrade from the schema itself; `agboss db status --json` lists the steps and their safety,
and `agboss db migrate` is the Job's command (`agboss migrate db` still works, with a deprecation warning).
A `pre-upgrade` / `PreSync` hook stays right for an upgrade that changes no schema: `migrate` prints
`nothing to apply` and exits 0. What `migrate` can check is the leases of running executions (it refuses with
`StoreError.LiveLeases` — thrown by the store package as `PostgresLiveLeasesError` / `MongoLiveLeasesError`; `--allow-live-leases` overrides); an idle
old pod holds none, so only scaling to zero proves that nothing old is running.
