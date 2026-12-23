---
section: Added
issue: 1664
---

**The reflection rollup store** (#1664): `ReflectionRollupRepository` keeps `$0` structural telemetry that outlives `historyTtl` — hourly
buckets of counters, latency histograms, per-node metrics and error codes, keyed by tenant, start, width, workflow, build, profile, experiment,
variant and shadow flag, and a bounded reservoir of anomaly samples (a ring per tenant, workflow and kind). In-memory (the default) and
SQLite (tables `agboss_reflection_rollups` and `agboss_reflection_anomalies`, a pure addition: no stamp change) stores are built in; a
store of your own proves itself with `reflectionRollupContract` (`@agboss/core/testing/contracts`, key `reflectionRollup` of
`storeConformance`). Erasure by tenant (and, for samples, owner, thread and root) deletes the rows, and `app.eraseData` reaches the store. A read's `scope` is
filtered by the store: `primary` (the default for samples: no experiment, no shadow dry run), `include-canaries` or `shadow-only`. A
write that is no delta — a negative, `NaN` or infinite counter, a histogram of other than nine buckets, a width that is not positive, an
Invalid Date, a node or error code named `__proto__`, `constructor` or `prototype` — is refused with `reflection.invalid-delta` before
anything is written; a store of your own calls `assertReflectionWrite` (`@agboss/core/stores`) first.

**The recorder and the reads** (#1664). A `ReflectionRecorder` turns an ended run (its steps, spend, errors, judge verdicts and guardrail
decisions) and a feedback into the delta and the sample; a shadow dry run's sample is marked and stays out of the primary scope.
`ReflectionService` reads `summarize`, `listAnomalies` and `getSample` at `$0` (no preview, no text); a percentile is interpolated inside
its histogram bucket, `60 000` ms in the open last one and `0` with no runs. `detectHotspots` ranks seven
deterministic hotspots (judge drift, tool spin, saturated cycle, abandoned pauses, cost, latency, cache misses) with the runs that show them;
its thresholds are a parameter with documented defaults, and a judge people disagree with flags every hotspot of its workflow
`judgeFirstBlocked`. `Reflection.periodic(...)` and `Reflection.disabled()` are the policy: `rollupTtl: Ttl.None` disables the rollups, an
unbounded TTL, a ring outside 0 to 200 or an unknown bucket window is refused (`reflection.unbounded-ttl`, `reflection.invalid-reservoir`,
`reflection.invalid-window`). The recorder is called from the history's save of an ended
run and from `app.recordFeedback`, and is not enabled yet: the `@Application` setting and `agboss reflect` follow.
