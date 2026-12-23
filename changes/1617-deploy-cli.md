---
section: Added
issue: 1617
---

**`agboss deploy generate | check` and `agboss check --deployment`** (#1617): the Kubernetes `Deployment`, Cloud Run `Service` and ECS Fargate task definition of an application,
written offline from what it declares — the grace period is the pre-stop wait + the HTTP drain (`drainTimeout` of `serveAppHttp`, 10 s, or `--drain-timeout`) + `shutdownTimeout` + 10 s,
the liveness window (90 s) is longer than the 60 s a lease takes to be taken over, the probes are the paths `@agboss/core/http` answers —, as one workload (`unified`) or an `ingress`
and a `worker` (`split`), with the `agboss db migrate --online-only` Job that runs before a rollout, named for its release. A SQLite application gets a `PersistentVolumeClaim` on
Kubernetes and is refused on Cloud Run and ECS, which keep no file. `check` proves any manifests, hand-written ones too (`Deployment`, `StatefulSet`, `List`, `ScaledObject`,
`HorizontalPodAutoscaler`, Cloud Run, ECS), exit 3 with the `[deploy.*]` code of what is wrong; a file or a value it cannot read is an error, and what it cannot check (another container
or kind, a `preStop` script, a probe that is no `httpGet`) a warning, never a silent pass. The KEDA `ScaledObject` and its wake query are not written yet (a follow-up of #786).
