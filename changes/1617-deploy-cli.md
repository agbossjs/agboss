---
section: Added
issue: 1617
---

**`agboss deploy generate | check` and `agboss check --deployment`** (#1617): the Kubernetes `Deployment`, Cloud Run `Service` and ECS Fargate task definition of an application,
written offline from what it declares — the grace period is the pre-stop wait + `shutdownTimeout` + 10 s, the liveness window (90 s) is longer than the 60 s a lease takes to be
taken over, the probes are the paths `@agboss/core/http` answers —, as one workload (`unified`) or an `ingress` and a `worker` (`split`), with the `agboss db migrate --online-only` Job
that runs before a rollout. `check` proves any manifests, hand-written ones too, exit 3 with `[deploy.grace-period-too-short]`, `[deploy.fargate-grace-above-platform-cap]`,
`[deploy.cloud-run-grace-exceeded]`, `[deploy.liveness-shorter-than-takeover]`, `[deploy.probe-path-mismatch]`, `[deploy.sqlite-shared-across-pods]`,
`[deploy.request-billing-on-worker]`, `[deploy.scale-to-zero-without-app-flag]` or `[deploy.connection-budget-exceeded]`. The KEDA `ScaledObject` and its wake query are not written yet
(a follow-up of #786).
