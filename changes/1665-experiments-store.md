---
section: Added
issue: 1665
---

**Online experiments, the store** (#1665, ADR-0048): a new infrastructure contract `ExperimentRepository` (`@agboss/core/stores`;
in-memory built in, `SqliteExperimentRepository` on the SQLite file) keeps `1 control + 1..N canary variants` of an experiment as
a versioned record — `replace` is a compare-and-set, so two writers of one version never overwrite each other — and the sticky
pins that keep a thread, owner or tenant on its first variant while weights move (`pin` is first-writer-wins). An
erasure of a thread, owner or tenant deletes its pins. The contract suite is `experimentContract`
(`@agboss/core/testing/contracts`, `StoreSet.experiment`). A store of your own implements `ExperimentRepository`; no migration
for an application that runs no experiment (the SQLite tables are pure additions).

**The ring and the verdicts.** The experiment's ring is 1 000 slots (`1 slot = 10 bps`): a variant that grows takes slots from control only, one that shrinks gives its own back to control, so no subject of an untouched variant ever changes variant (`slot-ring.ts`). A variant is judged against control hour by hour — Cochran–Mantel–Haenszel weights, Holm's step-down across the variants and O'Brien–Fleming spending over the runs gathered (`statistics.ts`, `holm.ts`, `alpha-spending.ts`, `evaluator.ts`) — so a change of weights during the day never confounds the rates, and each guardrail rolls back its own variant alone; a cold start's queue wait is never read, only the pure execution time.

**Per-variant release and canary claims.** `RootExecutionQueueRepository.releasePinnedBuildForExperiment(experimentId, variantId?)` takes an optional variant: aborting one canary releases only its queued roots (and drops its queued shadow forks) while its healthy siblings stay pinned. `RootClaimEligibility.pinnedOnly` is a canary worker's claim: only the roots pinned to its own build. A store of your own filters by `variant_id` and by the pin accordingly.

**Creating, reweighting and routing.** `ExperimentService` creates an experiment (`1..8` variants, `experiment.invalid-weights` / `experiment.too-many-variants` / `experiment.invalid` refusals), reweights and adds variants, aborts one variant or all (only that variant's queued roots are released), and promotes one — each a compare-and-set that is decided again on the record that won, never overwriting it. `ExperimentRouter` assigns a root to a variant by the weights and pins the assignment (control too) by thread, owner or tenant, so a reweight never moves a conversation (`stickyBy: "execution"` pins nothing: each run is its own subject); an aborted variant's threads fall back to control; a shadow mirror picks its variants by their own rates, each answered with the experiment's `maxConcurrentShadows`.

**Rollback monitor and ADR-0048.** `ExperimentMonitor.tick()` evaluates every active experiment and aborts, alone, the variant that crossed a guardrail or whose build had no live worker for `targetBuildOfflineGrace`, releasing only its queued roots; a variant fit to promote is marked `ready-to-promote` (`ManualGate`) or promoted (`AutoProgressive`). The decision is in ADR-0048.

**Variants run.** A root of `app.enqueue` that a `ProfileSplit` sends to a variant runs on the workflow set of the variant's profile — validated when the experiment is created, built with its first root, closed once no open experiment uses it — through every recovery, answer and queued child; an aborted variant's queued roots run on control. `createApp({ canary: true })` (or `AGBOSS_CANARY=true`) makes a worker claim and recover only its own build's trees. Ended experiments are deleted with their pins after `retention.experiments` (default 30 days). `releasePinnedBuildForExperiment` now also clears `targetProfile`: a store of your own must do the same.

**Shadow mirrors.** A `ShadowMirror` experiment queues a dry run of each live root per variant it falls to, at most `maxConcurrentShadows` at once. Its model calls are shed before they compete with live ones (`RateLimitPolicy.of({ shadowShedding: { atConcurrency: 0.8, belowHeadroom: 0.2 } })`, the first 429, a breaker that is not closed: `model.shadow-shed`), counted in `agboss.instance.experiments.shadow_dropped`. Its spend is `CostCategory.ShadowExperiment` (`shadow-experiment` in `CostReport.byCategory`), capped by the variant's `maxSpendUsd` and never charged to a production budget; `executionContext.isShadowExperiment` says so inside it. **Breaking:** `byCategory` has a new key, so a stored report without it is not read.
