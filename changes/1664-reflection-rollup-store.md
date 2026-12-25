---
section: Added
issue: 1664
---

**The reflection rollup store** (#1664): `ReflectionRollupRepository` keeps `$0` structural telemetry that outlives `historyTtl` — hourly
buckets of counters, latency histograms, per-node metrics and error codes, keyed by tenant, start, width, workflow, build, profile, experiment,
variant and shadow flag, and a bounded reservoir of anomaly samples (a ring per tenant, workflow, kind, experiment, variant and shadow flag). In-memory (the default) and
SQLite (tables `agboss_reflection_rollups`, `agboss_reflection_counted_runs`, `agboss_reflection_anomalies`, `agboss_reflection_scores` and `agboss_reflection_score_requests`, under the
stamp `115`, stop-required: an older build's erasure would leave their rows) stores are built in; a
store of your own proves itself with `reflectionRollupContract` (`@agboss/core/testing/contracts`, key `reflectionRollup` of
`storeConformance`). Erasure by tenant (and, for samples, owner, thread and root) deletes the rows, and `app.eraseData` reaches the store. A read's `scope` is
filtered by the store: `primary` (the default for samples: the ordinary traffic, so the runs outside every experiment and those of an experiment's `control`), `include-canaries` (the variants too) or `shadow-only` (the shadow dry runs, in neither of the others). A
write that is no delta — a counter that is no whole number from 0, a histogram of other than seventeen buckets, a width that is not positive, an
Invalid Date, a node or error code named `__proto__`, `constructor` or `prototype`, a sample of another tenant, run, workflow or slice than its delta's — is refused with `reflection.invalid-delta` before
anything is written; a store of your own calls `assertReflectionWrite` (`@agboss/core/stores`) first. A run is counted **exactly once** per phase (`held`, `ended`) however often its end is delivered: `(tenant, execution, phase)` is kept until the
delta's `countedUntil` in the same transaction. A run of an erased tree is refused (`ExecutionError.Erased`), and one an unfinished erasure blocks
(`ErasureInProgressError`). Every counter only grows and stops at `Number.MAX_SAFE_INTEGER`; a bucket keeps 200 node names and 200 error codes, the rest
under `other`; a read's or sweep's `limit` is a whole number from 1. The contract's target gives `markTreeErased`. The store answers
`holdsDataOf` (#1689) from its samples, scores and counted runs, so a tree's fence row stays while it keeps one of them, and it writes none of them
for a tree that is being collected.

**The recorder and the reads** (#1664). A `ReflectionRecorder` turns an ended run (its steps, spend, errors, judge verdicts and guardrail
decisions) and a feedback into the delta and the sample; a shadow dry run's sample is marked and stays out of the primary scope.
`ReflectionService` reads `summarize`, `listAnomalies` and `getSample` at `$0` (no preview, no text); a percentile is interpolated inside
its histogram bucket, 24 hours in the open last one and `0` with no runs (a histogram has a bound for each of 50 ms to 24 h, `LATENCY_BOUNDS_MS`, so a run of ten minutes is told from one of a minute). `detectHotspots` ranks seven
deterministic kinds (judge drift, tool spin, saturated cycle, abandoned pauses, cost, latency, cache misses) with the runs that show them;
its thresholds are a parameter with documented defaults, and a judge people disagree with flags every hotspot of its workflow
`judgeFirstBlocked`. No rule but the judge's speaks below 20 finished
runs: such a workflow is reported as `insufficient-data` with the runs seen and needed, never as healthy. A spin or a saturated cycle is a
hotspot from 5 % of the runs and `high` from 20 %; a share of the spend or of the latency needs two nodes to compare, a node alone is held to
its own earlier window. A sample lives `anomalyTtl` (14 days) though `historyTtl` is shorter; its owner's id is never told.
`Reflection.periodic(...)` and `Reflection.disabled()` are the policy: `rollupTtl: Ttl.None` disables the rollups, an
unbounded TTL, a ring outside 0 to 200 or an unknown bucket window is refused (`reflection.unbounded-ttl`, `reflection.invalid-reservoir`,
`reflection.invalid-window`).
The recorder is called at the end of a run
and from `app.recordFeedback`, and neither waits for it: a rollup joins a queue of at most 1,000 in the process and is written in the
background; the oldest is dropped, counted and named in one warning when the queue is full. A run counts the visit that ended it (its node,
error, tokens and spend), the time a person was asked is left out of its duration, a judge or guardrail whose own model call failed counts as
no verdict and no block, and a time nobody knows is in no histogram. A run is written again after a failed write, and the kept runs of the last
47 hours again when an instance starts, as the store counts each once; a feedback is written once at most.
A store of your own decides with the built-in stores' own functions of `@agboss/core/stores`: `addedMetrics(NO_METRICS, delta.metrics)` for a new
bucket, `reflectionMetricsOfText` for a kept one, `reflectionScoreClaimed` and `reflectionScoreRequestClaimed` for who gets a claimed row.
