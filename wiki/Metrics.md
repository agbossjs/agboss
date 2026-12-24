# Metrics

An application instance publishes the numbers an autoscaler and an operator need — queued work, its
step slots, the tree leases it holds, takeovers, hand-overs, ended executions and undo actions —
through **OpenTelemetry metrics** (#485). The core ships no exporter and opens no port: the
application gives it a `MeterProvider`, and any OpenTelemetry exporter takes the numbers to
Prometheus (and so to KEDA or an HPA), AWS CloudWatch, Google Cloud Monitoring or Azure Monitor.
How to scale on them — the Prometheus recipe, KEDA, an HPA, ECS, Cloud Run, Container Apps: [Autoscaling](Autoscaling).

## Giving the app a meter

`createApp(App, { meterProvider })` — any `MeterProvider` of `@opentelemetry/api`: an SDK one with
the readers you want, or the global one (`metrics.getMeterProvider()`). The instance takes one meter
from it, named `@agboss/core` at the framework's version. No `meterProvider` → no metrics: nothing
is loaded and no store is read for them.

<!-- snippet-context
import { Application } from "@agboss/core";
@Application({ name: "desk-application", version: "1.0.0", workflows: [] })
class DeskApplication {}
-->

```ts
import { createApp } from "@agboss/core";
import { MeterProvider, PeriodicExportingMetricReader, ConsoleMetricExporter } from "@opentelemetry/sdk-metrics";

const meterProvider = new MeterProvider({
  readers: [new PeriodicExportingMetricReader({ exporter: new ConsoleMetricExporter() })],
});
const app = await createApp(DeskApplication, { meterProvider });
```

At `app.close()` the instance removes its callbacks before its stores close (`onDestroy`): a scrape
of a stopping pod never reads a closed store. (The SDK may repeat a gauge's last value.)

## The metrics

The names, kinds, units and label keys are a contract (`src/metrics/metric-catalog.ts`, checked by
`tests/metrics/metric-catalog.test.ts`); a change is announced in the [Changelog](Changelog). The
Prometheus name is the official exporter's: `.` → `_`, a counter gets `_total`, a `{…}` unit is
dropped. No name carries its unit (OpenTelemetry's naming; #889): a collector that appends unit
suffixes scrapes `agboss_cluster_children_oldest_queued_age_seconds`, never a doubled suffix.

### Cluster — read from the shared store, the same on every instance

| Name (Prometheus)                                                                         | Kind  | Unit          | Value                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------- | ----- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss.cluster.children.queued` (`agboss_cluster_children_queued`)                       | gauge | `{execution}` | children launched with `ChildPlacement.AnyWorker` waiting to be claimed, every tenant and tree                                                                                                          |
| `agboss.cluster.children.running` (`agboss_cluster_children_running`)                     | gauge | `{execution}` | those claimed by an instance                                                                                                                                                                            |
| `agboss.cluster.children.oldest_queued.age` (`agboss_cluster_children_oldest_queued_age`) | gauge | `s`           | how long the longest-waiting queued child has waited, on the app's `Clock`; `0` when none                                                                                                               |
| `agboss.cluster.roots.queued` (`agboss_cluster_roots_queued`)                             | gauge | `{execution}` | roots `app.enqueue` accepted on any instance and no worker has claimed yet (#1614), every tenant; no shadow of an experiment                                                                            |
| `agboss.cluster.roots.oldest_queued.age` (`agboss_cluster_roots_oldest_queued_age`)       | gauge | `s`           | how long the longest-waiting queued root has waited, on the app's `Clock`; `0` when none                                                                                                                |
| `agboss.instance.roots.codec_skipped` (`agboss_instance_roots_codec_skipped`)             | gauge | `{execution}` | queued roots this instance passes over for want of a decoder of their payload's compression codec, and the later roots of their threads (#1689); `0` when none                                          |
| `agboss.cluster.roots.unleased` (`agboss_cluster_roots_unleased`)                         | gauge | `{execution}` | running roots no live instance holds (#786): handed over, crashed, or answered by `app.enqueueResume` and not taken yet                                                                                 |
| `agboss.cluster.roots.unclaimable` (`agboss_cluster_roots_unclaimable`)                   | gauge | `{execution}` | queued roots pinned to a build with no live worker, by `state` (#786): `unregistered` (no such build, nobody takes them), `offline` (a registered build at zero workers)                                |
| `agboss.cluster.work.refused` (`agboss_cluster_work_refused`)                             | gauge | `{work}`      | work a worker looked at and did not do (#786), by `kind` and `reason`: `incompatible`, `unknown` (another build has to take it), `failed`, `blocked` (tried again after a growing wait)                  |
| `agboss.cluster.wake_demand` (`agboss_cluster_wake_demand`)                               | gauge | `{work}`      | the work that needs a live worker (#786), by `queue` (`roots`, `children`, `pauses`, `holds`, `schedules`, `erasures`) and `tier` (`default`); the sum is `app.readClusterDemand()`'s `totalWakeDemand` |

All three come from **one** call of `ChildExecutionQueueRepository.countByStatus()` per
collection — an aggregate, never a read per tree (the SQLite store: one statement over its claims
index). A read that fails reports none of the three for that collection — never a stale or zero
value — and the log warns `metrics.child-queue-unreadable` once per failure streak.
| `agboss.cluster.models.circuit.state` | gauge | `{state}` | `provider`, `state` | a provider's breaker as the shared `RateLimitRepository` holds it, as a state set: `1` for the state it is in (`closed`, `open`, `half-open`), `0` for the other two; aggregate with `max`. A store that cannot be read reports no point (`metrics.circuit-breaker-unreadable`, once per streak of failures), never a stale one (#1612) |

The two root gauges come from **one** call of `RootExecutionQueueRepository.countByStatus()` per collection, the same way; a failed read reports
neither and the log warns `metrics.root-queue-unreadable` once per streak. Aggregate both with `max`. A queue that grows while its oldest age
rises means no worker claims: an `Ingress` front with no `Worker` (or `All`) instance on the same database ([Several instances](Several-instances#roles-and-the-root-queue-1614)).

The unleased roots and the wake demand come from **one** `app.readClusterDemand()` per collection. A read that fails, or a store without
the counts, reports neither and the log warns once per streak: a gap, never a `0` that looks idle. Take the total with
`sum(max by (queue, tier) (agboss_cluster_wake_demand))`. Both speak for the pool of the instance's own build. A queued root
pinned to another build with no worker is in `agboss.cluster.roots.unclaimable` instead; the log warns
`roots.pinned-build-unregistered` once per streak when that build was never registered.

### Per instance — this pod's own numbers

| Name (Prometheus)                                                 | Kind      | Unit           | Labels                                                             | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | --------- | -------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss.instance.build`                                           | gauge     | `{build}`      | `build_id`, `attested`, `unattested_reason`                        | always `1`; the build this instance runs ([ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies), #1461): `build_id` is the manifest's hash (`none` when unattested), `attested` whether start verified the build against its attested manifest, `unattested_reason` — only when it is not — the reason given to `AGBOSS_UNATTESTED_START_REASON`, else `not-attested`; a dashboard alerts on `attested == false` where production must be attested |
| `agboss.instance.step_slots.limit`                                | gauge     | `{slot}`       | —                                                                  | [`maxConcurrentSteps`](Several-instances#an-instances-cap-on-steps-332)                                                                                                                                                                                                                                                                                                                                                                                     |
| `agboss.instance.step_slots.busy`                                 | gauge     | `{slot}`       | —                                                                  | steps at work now                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agboss.instance.step_slots.free`                                 | gauge     | `{slot}`       | —                                                                  | `limit − busy`                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `agboss.instance.steps.waiting`                                   | gauge     | `{step}`       | —                                                                  | steps waiting for a slot now                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agboss.instance.leases.held`                                     | gauge     | `{lease}`      | —                                                                  | tree leases it holds: roots it moves, children it claimed, a parent waiting for children (its lease yielded, still its own); a released or lost lease is not held                                                                                                                                                                                                                                                                                           |
| `agboss.instance.leases.takeovers` (`…_total`)                    | counter   | `{takeover}`   | `reason`                                                           | [takeovers](Observability#lease-takeovers-501) it made — recoveries are `reason="recovered"` (and `"unwinding"`)                                                                                                                                                                                                                                                                                                                                            |
| `agboss.instance.steps.handed_over` (`…_total`)                   | counter   | `{step}`       | `reason`                                                           | [hand-overs](Observability#hand-overs-501) of its steps                                                                                                                                                                                                                                                                                                                                                                                                     |
| `agboss.instance.executions.ended` (`…_total`)                    | counter   | `{execution}`  | `workflow`, `outcome`                                              | executions that ended on it, children included: `finished` (`onExecutionEnd`), `failed`, `cancelled` (`onExecutionCancel`) or `stopped` (`onExecutionStop`)                                                                                                                                                                                                                                                                                                 |
| `agboss.instance.executions.active_duration`                      | histogram | `s`            | `workflow`, `start`                                                | active time of the root executions that finished on it (#1550): wall time without the time a human or a channel was asked; buckets 0.1 s to 1 h                                                                                                                                                                                                                                                                                                             |
| `agboss.instance.executions.output_tokens`                        | histogram | `{token}`      | `workflow`, `start`                                                | output tokens the whole tree of a finished root execution billed (#1550)                                                                                                                                                                                                                                                                                                                                                                                    |
| `agboss.instance.executions.spend`                                | histogram | `USD`          | `workflow`, `start`                                                | spend of the whole tree of a finished root execution (#1550)                                                                                                                                                                                                                                                                                                                                                                                                |
| `agboss.instance.executions.soft_limit_exceeded` (`…_total`)      | counter   | `{execution}`  | `workflow`, `start`, `dimension`                                   | finished root executions past a soft limit of their workflow (#1550): `duration`, `output-tokens` or `usd`; a mark, never a failure                                                                                                                                                                                                                                                                                                                         |
| `agboss.instance.compensations` (`…_total`)                       | counter   | `{action}`     | `workflow`, `outcome`                                              | [automatic undo actions](Observability#automatic-undo) that ended on it: `compensated` or `failed`                                                                                                                                                                                                                                                                                                                                                          |
| `agboss.instance.pauses.opened` (`…_total`)                       | counter   | `{pause}`      | `workflow`, `target`, `channel`                                    | pauses whose channel it asked (#943); a re-entry of a sent pause is not counted; at least once under a takeover race — a zombie that asks again after its tree was taken over can count a pause twice                                                                                                                                                                                                                                                       |
| `agboss.instance.pauses.closed` (`…_total`)                       | counter   | `{pause}`      | `workflow`, `target`, `channel`, `reason`                          | pauses it closed: `answered`, `expired`, `cancelled`, `withdrawn`, `tree-ended`, `reassigned`                                                                                                                                                                                                                                                                                                                                                               |
| `agboss.instance.pauses.time_to_answer` (`…_seconds_bucket`)      | histogram | `s`            | `workflow`, `target`, `channel`                                    | how long a pause waited for a human answer, asked to answered; buckets 1 min, 5 min, 15 min, 1 h, 4 h, 1 day, 3 days; an expiry's decision is no answer                                                                                                                                                                                                                                                                                                     |
| `agboss.instance.pauses.timeout_changed` (`…_total`)              | counter   | `{pause}`      | `workflow`, `target`, `channel`                                    | deadlines it changed ([`app.setPauseTimeout`](App#appsetpausetimeout-pauseid-timeout-reason--tenantid-ownerid--actor-942-1307))                                                                                                                                                                                                                                                                                                                             |
| `agboss.instance.pauses.reassigned` (`…_total`)                   | counter   | `{pause}`      | `workflow`, `target`, `channel`                                    | open pauses it moved to another assignee ([`app.reassignPause`](App)), labelled by the replacement                                                                                                                                                                                                                                                                                                                                                          |
| `agboss.instance.pauses.answers_not_taken` (`…_total`)            | counter   | `{pause}`      | `workflow`, `target`, `channel`, `reason`                          | answers it closed because no step took them: `cancelled` or `tree-ended`                                                                                                                                                                                                                                                                                                                                                                                    |
| `agboss.instance.pauses.poll_failures` (`…_total`)                | counter   | `{poll}`       | `workflow`, `target`, `channel`                                    | polls of a channel that threw, ran past its `timeout` or gave an outcome the framework cannot use ([Pauses → poll](Pauses#asking-the-system-instead-of-waiting-for-it-poll-1492), #1492); each is retried after a growing pause                                                                                                                                                                                                                             |
| `agboss.cluster.pauses.notices.waiting`                           | gauge     | `{mailbox}`    | —                                                                  | pause mailboxes with notices waiting for delivery, read from the pause store (aggregate with `max`)                                                                                                                                                                                                                                                                                                                                                         |
| `agboss.cluster.pauses.notices.dead`                              | gauge     | `{mailbox}`    | —                                                                  | pause mailboxes set aside after delivery kept failing (aggregate with `max`)                                                                                                                                                                                                                                                                                                                                                                                |
| `agboss.instance.executions.held` (`…_total`)                     | counter   | `{execution}`  | `workflow`, `reason`                                               | executions the instance held (#1458: the framework froze them instead of failing them — `checkpoint-unreadable`, `required-input-missing`, `restored-value-invalid`, `model-snapshot-mismatch`); expected to stay at zero                                                                                                                                                                                                                                   |
| `agboss.cluster.executions.held`                                  | gauge     | `{execution}`  | —                                                                  | execution trees the framework holds now, read from the lease store (aggregate with `max`)                                                                                                                                                                                                                                                                                                                                                                   |
| `agboss.cluster.executions.held.by_reason`                        | gauge     | `{execution}`  | `reason`                                                           | the same, per hold reason (#1552): every reason reads 0 when none is held (aggregate with `max`)                                                                                                                                                                                                                                                                                                                                                            |
| `agboss.cluster.executions.oldest_held.age`                       | gauge     | `s`            | `reason`                                                           | how long the oldest tree held for each reason has been held (#1552; 0 when none; aggregate with `max`) — alert on it, not on the count                                                                                                                                                                                                                                                                                                                      |
| `agboss.instance.holds.policy_actions` (`…_total`)                | counter   | `{action}`     | `workflow`, `reason`, `action`, `outcome`                          | what the hold policy did on its own (#1552): `auto-lift` (`lifted`, `gone`), `ttl-cancel` (`cancelled`, `gone`, `undo-blocked`, `failed`), `escalation` (`initial-sent`, `escalated-logged`, `initial-failed`, …)                                                                                                                                                                                                                                           |
| `agboss.instance.resume.skipped_newer_format` (`…_total`)         | counter   | `{execution}`  | —                                                                  | executions the instance left to a newer build because their snapshot is of a higher format than it reads (#1465: neither continued nor held; logged, throttled, as `resume.newer-snapshot-format`), and once per such snapshot the child queue's allowlist meets (its queued children are left to a newer build); non-zero during an upgrade that raised the format, then back to zero                                                                      |
| `agboss.instance.store_calls.timed_out` (`…_total`)               | counter   | `{call}`       | `contract`, `operation`, `source`, `kind`                          | store calls the instance gave up on at their bound (#928): `source` `framework` (the bound) or `command` (the store's own timeout); `kind` `leased` (a hand-over), `unleased` or `long`; logged as `store.call-timeout`                                                                                                                                                                                                                                     |
| `agboss.instance.costs.unknown` (`…_total`)                       | counter   | `{pass}`       | `workflow`                                                         | [lost passes of unknown cost](FinOps#a-lost-pass-unknown-cost-853) its passes recorded, whether the execution then finished, failed or was cancelled (#853, #875)                                                                                                                                                                                                                                                                                           |
| `agboss.instance.costs.unknown_unrecorded` (`…_total`)            | counter   | `{read}`       | `workflow`                                                         | its takeovers whose read of the lost passes failed: no Unknown entry recorded for them, logged `cost.unknown-unrecorded` (#875)                                                                                                                                                                                                                                                                                                                             |
| `agboss.instance.models.calls` (`…_total`)                        | counter   | `{call}`       | `provider`, `model`, `operation`, `workflow`, `outcome`            | model calls that ended (chat, streamed chat, decisions, embeddings), by the serving provider; a fallback hop is its own call (#1612)                                                                                                                                                                                                                                                                                                                        |
| `agboss.instance.models.call.duration` (`…_seconds_bucket`)       | histogram | `s`            | `provider`, `model`, `operation`                                   | a call's whole latency, queue wait and retries included                                                                                                                                                                                                                                                                                                                                                                                                     |
| `agboss.instance.models.ttft` (`…_seconds_bucket`)                | histogram | `s`            | `provider`, `model`                                                | time to the first content token of a **streamed** call; never recorded for a call that is not streamed                                                                                                                                                                                                                                                                                                                                                      |
| `agboss.instance.models.tokens` (`…_total`)                       | counter   | `{token}`      | `provider`, `model`, `workflow`, `kind`                            | billed tokens by `kind`: `input` (uncached), `output`, `cache_read`, `cache_write`                                                                                                                                                                                                                                                                                                                                                                          |
| `agboss.instance.models.spend` (`…_USD_total`)                    | counter   | `USD`          | `provider`, `model`, `workflow`                                    | USD billed, under the serving provider and model                                                                                                                                                                                                                                                                                                                                                                                                            |
| `agboss.instance.models.queue.waiting`                            | gauge     | `{call}`       | `provider`                                                         | calls waiting in the provider's `rateLimitPolicy` queue of this instance                                                                                                                                                                                                                                                                                                                                                                                    |
| `agboss.instance.models.queue.wait` (`…_seconds_bucket`)          | histogram | `s`            | `provider`                                                         | how long a call waited before it was let in                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `agboss.instance.models.rate_limit.throttles` (`…_total`)         | counter   | `{throttle}`   | `provider`                                                         | 429 answers that slowed the provider's queue down                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agboss.instance.models.circuit.transitions` (`…_total`)          | counter   | `{transition}` | `provider`, `from`, `to`                                           | state changes of a provider's breaker made by this instance's calls                                                                                                                                                                                                                                                                                                                                                                                         |
| `agboss.instance.models.fallbacks` (`…_total`)                    | counter   | `{fallback}`   | `from_provider`, `to_provider`, `from_model`, `to_model`, `reason` | calls that moved down a fallback chain                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agboss.instance.rag.retrievals` (`…_total`)                      | counter   | `{retrieval}`  | `rag`, `workflow`, `mode`, `outcome`                               | `@Rag` retrievals; `mode` is `lexical`, `dense` or `hybrid`, `outcome` `succeeded`, `empty` (no passage) or `failed`                                                                                                                                                                                                                                                                                                                                        |
| `agboss.instance.rag.retrieval.duration` (`…_seconds_bucket`)     | histogram | `s`            | `rag`, `mode`                                                      | how long a retrieval took                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `agboss.instance.rag.retrieval.results` (`…_bucket`)              | histogram | `{document}`   | `rag`, `mode`                                                      | passages returned; a rise of the 0 bucket is an empty index or a broken query                                                                                                                                                                                                                                                                                                                                                                               |
| `agboss.instance.rag.reranks` (`…_total`)                         | counter   | `{rerank}`     | `rag`, `reranker`, `workflow`, `outcome`                           | `@RagReranker` runs: `reranked`, `fell-back`, `failed`                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agboss.instance.rag.rerank.duration` (`…_seconds_bucket`)        | histogram | `s`            | `rag`, `reranker`                                                  | how long a rerank took                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agboss.instance.channels.deliveries` (`…_total`)                 | counter   | `{delivery}`   | `channel`, `kind`, `outcome`                                       | outbound calls to a `@Channel`: `kind` is `ask`, `notice` or `poll`                                                                                                                                                                                                                                                                                                                                                                                         |
| `agboss.instance.channels.delivery.duration` (`…_seconds_bucket`) | histogram | `s`            | `channel`, `kind`                                                  | how long an outbound call took                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `agboss.instance.channels.inbound` (`…_total`)                    | counter   | `{event}`      | `channel`, `transport`, `outcome`                                  | inbound events a channel's webhook, socket or bot poll reported with `reportChannelInbound`                                                                                                                                                                                                                                                                                                                                                                 |
| `agboss.instance.channels.inbound.duration` (`…_seconds_bucket`)  | histogram | `s`            | `channel`, `transport`                                             | how long an inbound event took to handle                                                                                                                                                                                                                                                                                                                                                                                                                    |

The four slot gauges exist only when the application sets `maxConcurrentSteps`. Counters count
since the instance started.

**Labels are bounded by the code**: `reason` is a `LeaseTakeoverReason` or a `HandOverReason`,
`target` and `channel` the pause's target and channel names, `outcome` one of four on `executions.ended` and a `CompensationStatus` on `compensations`, `start` one of the application's starts, `dimension` one of three on `executions.soft_limit_exceeded`, `workflow` one of the application's
workflow names. Never a tenant, an execution, a thread, an instance id or an error message — the pod
is the scrape target's own label (`pod`, `instance`) or the OTel resource's `service.instance.id`.
The counters come from a built-in observer the instance calls before the project's
[observers](Observability), on the event as it is (it reads enums and names only, so no PII mask
runs for it).

### The model, knowledge-base and channel metrics (#1612)

These are counted only on an instance that has a `meterProvider`; labels are code-owned names and enums.
`model` is bounded by the application's own models — its primary models, the models its providers' fallback chains map
them to and those of the active profile — and any other string a custom transport answers with is `other`: a provider
cannot grow the series without bound. `workflow` is the workflow of the running step, empty for a call made outside one.
Durations are measured on the application's `Clock`. No tenant, execution, thread or error text is a label.

A PromQL for the cache hit ratio, the spend rate and the breaker:

```promql
sum(rate(agboss_instance_models_tokens_total{kind="cache_read"}[5m])) / sum(rate(agboss_instance_models_tokens_total{kind=~"input|cache_read"}[5m]))
sum by (provider, model) (rate(agboss_instance_models_spend_USD_total[5m]))
max by (provider) (agboss_cluster_models_circuit_state{state="open"}) == 1
```

**Reporting what a channel receives.** `@agboss/{slack,telegram,github}` and the cloud HTTP adapter tell what their
webhook, socket or bot poll received with `reportChannelInbound(app, { channel, transport, outcome, durationSeconds })`
(root entry). `channel` is checked against the application's `@Channel` names (`unknown` when it is not one),
`transport` is `webhook`, `socket` or `bot-poll`, `outcome` one of `accepted`, `duplicate`, `ignored`,
`unauthorized`, `failed`. It is a no-op on an app without a `meterProvider`, and never throws.

**Generated artifacts.** `agboss observability generate --out-dir ops/observability` writes the Collector config, the
Prometheus rules and the Grafana dashboard for the application (see [CLI](CLI#observability-1612)); `agboss
observability check --dir ops/observability` fails a rule or a panel that sums an `agboss_cluster_*` gauge — every
replica reports the same value, so `sum` multiplies it by the replica count; use `max`.

## Counting a cluster value once

Every instance reports the cluster gauges, each the value it read from the one shared store: with
three pods and twelve queued children, every pod reports `12`. **Aggregate cluster gauges with
`max` and per-instance ones with `sum`** — in a PromQL query, a KEDA trigger, a CloudWatch
statistic (`Maximum`), a Cloud Monitoring aligner (`ALIGN_MAX` / reducer `REDUCE_MAX`):

```promql
max(agboss_cluster_children_queued)            # 12 — never sum(...), which is 36
sum(agboss_instance_step_slots_busy)           # the steps at work over every pod
```

Why not one reporting pod: a "reporter" lease is one more lease to get right, a gap in the signal at
each failover, and a scrape of the wrong pod reads nothing. One indexed count per pod per scrape
interval is cheap.

## Scale signals

| Signal                                                  | Expression                                                                                                                                                                                       | Meaning                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **Demand** (scale out)                                  | `max(agboss_cluster_children_queued) + sum(agboss_instance_steps_waiting) + sum(agboss_instance_step_slots_busy)`                                                                                | the steps that want a slot now; target per pod = its `maxConcurrentSteps` |
| **Idle** (safe to scale in to a minimum of one or more) | `max(agboss_cluster_children_queued) + max(agboss_cluster_children_running) + sum(agboss_instance_leases_held) + sum(agboss_instance_step_slots_busy) + sum(agboss_instance_steps_waiting) == 0` | nothing queued, running, held or at work anywhere                         |

A parent waiting for its children holds its lease, and a claimed child between two steps holds its
lease: neither reads idle (`tests/metrics/scale-signals.test.ts` looks at every turn of a tree and
never sees idle before its end). Roots arrive through your own endpoints, not a queue: they count
through their slots and leases once they run. A scale-in still removes a pod that may hold work —
its graceful stop (`app.close({ timeout })` within the pod's termination grace) and the
[recovery](Several-instances#recovery) of what it hands over are what make that safe —
[Autoscaling → Graceful termination](Autoscaling#graceful-termination).
That recovery is a live pod's sweep: until it takes a root handed over, or left by a crash, none of the gauges of this
expression shows it (#751), so never scale to zero on idle alone. `agboss.cluster.roots.unleased` does show it (#786,
[`hand-over-window.test.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/tests/metrics/hand-over-window.test.ts)).
At zero pods, though, nothing exports a metric: a pool that rests at zero is woken by a query of the database
([Scaling a worker pool to zero](Deploying-on-Kubernetes#scaling-a-worker-pool-to-zero)).

## Testing

`testWith(App, { instances: [{ meterProvider: a }, { meterProvider: b }] })` gives each instance
its own provider, in its own entry (#831; an entry without one = no metrics there); read it with an
in-memory reader:

<!-- snippet-context
import { Application } from "@agboss/core";
@Application({ name: "desk-application", version: "1.0.0", workflows: [] })
class DeskApplication {}
-->

```ts
import { expect } from "vitest";
import { testWith } from "@agboss/core/testing";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";

class InMemoryReader extends MetricReader {
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

const reader = new InMemoryReader();
const test = testWith(DeskApplication, {
  instances: [{ meterProvider: new MeterProvider({ readers: [reader] }) }],
});

test("an idle instance holds no lease", async ({ app }) => {
  await app.ready();
  const { resourceMetrics } = await reader.collect();
  const held = resourceMetrics.scopeMetrics
    .flatMap((scope) => scope.metrics)
    .find((metric) => metric.descriptor.name === "agboss.instance.leases.held");
  expect(held?.dataPoints[0]?.value).toBe(0);
});
```

## Your own store

Every `ChildExecutionQueueRepository` answers `countByStatus(): Promise<ChildExecutionQueueCounts>`
— `{ queued, running, oldestQueuedAt? }` over every tenant and tree, in one round trip. The queue
contract (`childExecutionQueueContract`, and so `storeConformance`) checks it: empty, rows of
several tenants and trees by status, the oldest _still queued_ (a claim of the oldest moves it),
both instances read the same, a tree's rows gone with its root, a lost claim queued again, forty
rows claimed by two instances at once counted once. [Your own store](Your-own-store).
