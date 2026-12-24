---
section: Added
issue: 1617
---

**`agboss deploy generate | check` and `agboss check --deployment`** (#1617): the Kubernetes `Deployment`, Cloud Run `Service` and ECS Fargate task definition of an application,
written offline from what it declares — the grace period is the pre-stop wait + the HTTP drain (`drainTimeout` of `serveAppHttp`, 10 s, or `--drain-timeout`) + `shutdownTimeout` + 10 s,
the liveness window (90 s) is longer than the 60 s a lease takes to be taken over, the probes are the paths `@agboss/core/http` answers —, as one workload (`unified`) or an `ingress`
and a `worker` (`split`; `--with-api` adds an `api` for callers that wait), with the `agboss db migrate --online-only` Job that runs before a rollout, named for its release. A SQLite application gets a `PersistentVolumeClaim` on
Kubernetes and is refused on Cloud Run and ECS, which keep no file. `check` proves any manifests, hand-written ones too (`Deployment`, `StatefulSet`, `List`, `ScaledObject`,
`HorizontalPodAutoscaler`, Cloud Run, ECS), exit 3 with the `[deploy.*]` code of what is wrong. Exit 0 is only for manifests it understood: a role that only a label says, a replica count, a grace period
or a place of the SQLite file that the manifests leave open, a kustomization that changes something is `unverified`, the new **exit code 10**, with what settles it. The rules are held to the application's
workloads (an `agboss.dev/` label, a role of ours in `--role`, `--workload <list>`, their image); another `Deployment` or `StatefulSet` in the folder is `unverified` until
`agboss.dev/role: none` or the `--workload` list says that it is another's. `generate` also writes `ROLLOUT.md`, one
script that waits for the migration, however long, stops when it has failed and only then applies the workloads. A worker that may be at zero needs a KEDA trigger that can see its work:
none, or only `cpu`, `memory` and `cron`, is an error (`[deploy.scale-to-zero-missing-store-trigger]`), and any other is `unverified`; a trigger's threshold that is not `maxConcurrentSteps` is a warning. `generate --keda` writes the
KEDA `ScaledObject` with the wake query of the application's database driver (#786) and its `TriggerAuthentication`, and `check` knows that query from another.
