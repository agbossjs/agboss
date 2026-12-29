---
section: Fixed
issue: 1665
---

**A variant of an online experiment is advanced only by what it did at the weight it has** (#1665, ADR-0048). `minRunsPerVariant`, non-inferiority and the objective are read from the hours that began since its last change of weight, so runs at 50 % no longer promote a variant that broke at 1 %; a rollback still reads every hour. Each step of `stepsBps` therefore collects its runs anew. A variant an operator gave weight 0 is never marked, stepped or promoted by the monitor, and an operator's reweight during a look of the monitor stands: what was decided for the old weight is not written.

**Stalled pauses are compared within their cohort.** `maxStalledPauseDelta` divides the runs with a pause that waited too long by the runs that asked a pause, or ended with none asked, in the same hour. Before, it divided them by the runs that ended in the hour of the stall: a variant whose every run hung was never found, and a healthy one was rolled back after a reweight or with several pauses a run. The rollups have a new counter `pauseCohortRuns`, `stalledPauseRuns` counts a run once and in the hour of the asking, and `recordRunDelta` takes the phase `pause-cohort:<hour>`; a `ReflectionRollupRepository` of your own that keeps `metrics` through `addedMetrics` and `reflectionMetricsOfText` needs no change.

**`app.experiments.create` warns of an overlap.** A split that shares tenants of a workflow with an older one gets none of the shared roots until the older one has ended; the warning names the older experiment.
