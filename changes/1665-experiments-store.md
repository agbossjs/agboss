---
section: Added
issue: 1665
---

**Online experiments, the store** (#1665, ADR-0048): a new infrastructure contract `ExperimentRepository` (`@agboss/core/stores`;
in-memory built in, `SqliteExperimentRepository` on the SQLite file) keeps `1 control + 1..N canary variants` of an experiment as
a versioned record — `replace` is a compare-and-set, so two writers of one version never overwrite each other — and the sticky
pins that keep a thread, owner, tenant or execution on its first variant while weights move (`pin` is first-writer-wins). An
erasure of a thread, owner or tenant deletes its pins. The contract suite is `experimentContract`
(`@agboss/core/testing/contracts`, `StoreSet.experiment`). A store of your own implements `ExperimentRepository`; no migration
for an application that runs no experiment (the SQLite tables are pure additions).

**The ring and the verdicts.** The experiment's ring is 1 000 slots (`1 slot = 10 bps`): a variant that grows takes slots from control only, one that shrinks gives its own back to control, so no subject of an untouched variant ever changes variant (`slot-ring.ts`). A variant is judged against control hour by hour — Cochran–Mantel–Haenszel weights, Holm's step-down across the variants and O'Brien–Fleming spending over the runs gathered (`statistics.ts`, `holm.ts`, `alpha-spending.ts`, `evaluator.ts`) — so a change of weights during the day never confounds the rates, and each guardrail rolls back its own variant alone; a cold start's queue wait is never read, only the pure execution time.

**Per-variant release and canary claims.** `RootExecutionQueueRepository.releasePinnedBuildForExperiment(experimentId, variantId?)` takes an optional variant: aborting one canary releases only its queued roots (and drops its queued shadow forks) while its healthy siblings stay pinned. `RootClaimEligibility.pinnedOnly` is a canary worker's claim: only the roots pinned to its own build. A store of your own filters by `variant_id` and by the pin accordingly.
