---
section: Added
issue: 1664
---

**The reflection rollup store** (#1664): `ReflectionRollupRepository` keeps `$0` structural telemetry that outlives `historyTtl` — hourly
buckets of counters, latency histograms, per-node metrics and error codes, keyed by tenant, start, width, workflow, build, profile, experiment,
variant and shadow flag, and a bounded reservoir of anomaly samples (a ring per tenant, workflow and kind). In-memory (the default) and
SQLite (tables `agboss_reflection_rollups` and `agboss_reflection_anomalies`, a pure addition: no stamp change) stores are built in; a
store of your own proves itself with `reflectionRollupContract` (`@agboss/core/testing/contracts`, key `reflectionRollup` of
`storeConformance`). Erasure by tenant (and, for samples, owner, thread and root) deletes the rows. A read's `scope` is
filtered by the store: `primary` (the default for samples: no experiment, no shadow dry run), `include-canaries` or `shadow-only`. A
write that is no delta — a negative, `NaN` or infinite counter, a histogram of other than nine buckets, a width that is not positive, an
Invalid Date, a node or error code named `__proto__`, `constructor` or `prototype` — is refused with `reflection.invalid-delta` before
anything is written; a store of your own calls `assertReflectionWrite` (`@agboss/core/stores`) first. Nothing records into it yet.
