---
section: Added
issue: 1664
---

**An application records its runs for reflection** (#1664): `@Application({ reflection })` takes `Reflection.periodic({ rollupTtl,
bucketWindow, anomalyReservoirPerBucket, anomalyTtl })` or `Reflection.disabled()`; unset, it records with the defaults (rollups 30 days, 25 samples
per workflow, kind and slice for 14 days), at no model cost. `app.reflection` and the injectable `ReflectionService` (`deps: [ReflectionService]`)
read `summarize`, `detectHotspots`, `listAnomalies` and `getSample`; a read names its tenant (`validation.tenant-required`). The retention sweep
removes the rows past their TTL. A dry run is not counted.

**A ring of samples per slice** (#1664): the samples of an experiment's variant and of shadow runs have rings of their own, so they never push
a primary run's sample out. `listAnomalies` of the store takes `experimentId` and `variantId`. A store of your own trims by
`(tenant_id, workflow, bucket_kind, experiment_id, variant_id, is_shadow)`.

**A rollup is refused behind a running erasure** (#1664): `recordRunDelta` and `recordFeedbackDelta` of the in-memory and SQLite stores
check, in their own transaction, that no unfinished erasure blocks the delta's tenant, or the owner and thread of its sample or of the tree's fence row
(`execution.erasure-in-progress`). A store of your own does the same; the erasure contract has the case.
