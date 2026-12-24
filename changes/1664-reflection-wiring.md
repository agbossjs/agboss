---
section: Added
issue: 1664
---

**An application records its runs for reflection** (#1664): `@Application({ reflection })` takes `Reflection.periodic({ rollupTtl,
bucketWindow, anomalyReservoirPerBucket, anomalyTtl })` or `Reflection.disabled()`; unset, it records with the defaults (rollups 30 days, 25 samples
per workflow, kind and slice for 14 days), at no model cost. `app.reflection` and the injectable `ReflectionService` (`deps: [ReflectionService]`)
read `summarize`, `detectHotspots`, `listAnomalies` and `getSample`; a read names its tenant (`validation.tenant-required`). The retention sweep
removes the rows past their TTL. A dry run is not counted. The rollups are written in the background: `app.close` writes what waits within the
shutdown timeout, and an application that keeps its history records the runs of the last 47 hours again when it starts, so a run is not lost to a
crash (each counts once). `detectHotspots` answers `{ hotspots, workflows }`: `workflows` names those with too few runs to judge.
