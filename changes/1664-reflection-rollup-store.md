---
section: Added
issue: 1664
---

**The reflection rollup store** (#1664): `ReflectionRollupRepository` keeps `$0` structural telemetry that outlives `historyTtl` — hourly
buckets of counters, latency histograms, per-node metrics and error codes, keyed by tenant, hour, workflow, build, profile, experiment,
variant and shadow flag, and a bounded reservoir of anomaly samples (a ring per tenant, workflow and kind). In-memory (the default) and
SQLite (tables `agboss_reflection_rollups` and `agboss_reflection_anomalies`, a pure addition: no stamp change) stores are built in; a
store of your own proves itself with `reflectionRollupContract` (`@agboss/core/testing/contracts`, key `reflectionRollup` of
`storeConformance`). Erasure by tenant (and, for samples, owner, thread and root) deletes the rows, and `app.eraseData` reaches the store. A `ReflectionRecorder` turns an ended run (its steps, spend, errors, judge verdicts and guardrail decisions) and a feedback into the delta and the sample (names are checked: `__proto__` and its like are refused; a shadow run keeps no sample), `ReflectionService` reads `summarize`, `listAnomalies` and `getSample` at `$0` (no preview, no text). The recorder is called from the history's save of an ended run and from `app.recordFeedback`, and is not enabled yet: `Reflection.periodic` / `Reflection.disabled`, the hotspot detectors and `agboss reflect` follow.
