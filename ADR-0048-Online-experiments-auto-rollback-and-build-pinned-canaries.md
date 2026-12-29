# ADR-0048: Online experiments, per-variant auto-rollback and build-pinned canaries

Status: accepted (#1665; epic #1609), including `/control/v1/experiments/*` and `agboss experiments --remote` (#1626). Builds on ADR-0045 (the durable root queue), ADR-0043 (resume across builds) and ADR-0046 (a dry run).

## Context

Offline gates (`agboss check --against`, `eval matrix`, shadow replay, the holdout) cannot see live multi-turn behaviour or move
live traffic across `1..N` canaries at changing percentages. A naive splitter gets six things wrong: a reweight flips
conversations between canaries; pooled daily rates are confounded when the weights change mid-day, and `N` canaries looked at
continuously turn a 5 % error into 25 %; a `1 %` canary that scales from zero is blamed for its container's cold start; shadow
runs compete with live callers and customers' budgets; a pause nobody answers looks like `0 %` failed until its deadline; and an
aborted canary's runs pollute the default reflection.

## Decision

1. **`1 control + 1..8 canary variants`, three modes.** `ProfileSplit` (shares of callers go to candidate profiles),
   `BuildSplit` (shares go to concurrent builds, pinned on the root queue by `target_build_id`), `ShadowMirror` (every caller
   runs on control; an independent `mirrorBps` per shadow variant, drawn by its own hash of the execution, is
   mirrored into a `dryRun`). Weights are basis points in steps
   of 10; split weights add up to at most `10 000`, the rest is control's; a shadow's rates are independent.
2. **A ring of 1 000 slots (`1 slot = 10 bps`) keeps a reweight from moving a conversation.** A variant that grows takes
   slots from control only; one that shrinks (or is aborted) gives its own back to control. No slot moves between two variants
   that stay active. A subject (a thread, owner, tenant or execution, `stickyBy`) lands on one slot by a hash of the
   experiment's salt; its first assignment — control's too — is pinned in `ExperimentRepository`, first writer wins, so two
   instances answer alike. `"execution"` writes no pin: a run is asked about once. A pin names only what its kind is erased by: a
   thread's its thread and owner, an owner's its owner, a tenant's the tenant, so an erasure of one thread does not move its
   owner. It is written in the transaction that asks whether an erasure covers the tree it is written for, so none is left behind
   one. Control's roots carry the experiment and `"control"`; a subject whose variant was aborted runs on control and is counted
   for no arm: it had some of the variant.
3. **Every change is a compare-and-set on the record's `version`.** An operator's reweight and a guardrail's rollback racing on
   two instances both land: the loser reads the winner's record and decides again; after a few losses `experiment.conflict`,
   nothing written. What the monitor decides — a mark, a step, a promotion — holds for the weight it judged: when an operator gave the
   variant another one during the look, the operator's stands and nothing is written.
4. **Each variant is judged hour against hour, by a test that may be looked at as often as one likes.** The evidence against
   "the variant's rate is at most `limit` above control's" is an e-process: for each hour that is over and that both arms ran in, a
   product of likelihood ratios of the variant's and control's counts, whose expected value under that hypothesis is at most 1
   whatever happened before. By Ville's inequality it ever reaches `1/α` with a chance of at most `α`, however often it is read.
   It is exact for counts — no normal approximation, no variance — and an hour is compared only with itself, so a change of the
   weights during the day confounds nothing. The construction is that of R. J. Turner and P. D. Grünwald, "Exact Anytime-valid
   Confidence Intervals for Contingency Tables and Beyond", arXiv:2203.09785 (Theorem 2, eq. 9 and 12, the risk difference of
   section 3.1), over the blocks of R. J. Turner, A. Ly and P. D. Grünwald, "Generic E-Variables for Exact Sequential k-Sample
   Tests that allow for Optional Stopping", arXiv:2106.02693 (Theorem 1): one looks between blocks, never inside one, so a
   comparison reads only hours that are over. The stakes put on later starts let it find a variant that breaks after days.
   The 5 % of an experiment is split over its variants (Bonferroni, the ended ones too) and over the tests of a variant: error
   0.30, spin, guardrail blocks, stalled pauses, p95 and absolute failure 0.10 each, non-inferiority 0.20. **The 5 % is of the
   variants an experiment begins with.** One added later is tested at 5 % over the count at that time, on top of what the others were
   tested at before: `n` variants that grow to `m` one at a time are wrong in at most `5 % · (1 + 1/(n+1) + … + 1/m)` of the
   experiments, 13.6 % for one that grows to eight. Whoever wants 5 % names every variant at the start, with weight 0 if need be. Each new
   weight of a variant is one more test of its non-inferiority, at that test's share.

   Measured, seeded, 336 hourly looks (14 days), runs an hour of control/variant:

   | variant equal to control, 2 000 experiments | base 2 % | base 5 % | base 10 % |
   |---|---|---|---|
   | 95/5 | 0.40 % rolled back | 0.20 % | 0.75 % |
   | 200/200 | 0.30 % | 0.80 % | 0.35 % |
   | 500/500 | 0.30 % | 0.40 % | 0.50 % |
   | five variants, 120/40 each | 0.40 % | 0.40 % | 0.30 % |

   | variant worse, 200 experiments, all found: median (90 %) hours to the rollback | 5 → 10 % | 5 → 15 % | 5 → 30 % | 2 → 50 % |
   |---|---|---|---|---|
   | 95/5 | 48 (119) | 17 (35) | 5 (8) | 4 (4) |
   | 200/200 | 4 (7) | 2 (3) | 1 (1) | 1 (1) |
   | 500/500 | 2 (3) | 1 (1) | 1 (1) | 1 (1) |
   | five variants, 120/40 each | 15 (26) | 5 (9) | 2 (2) | 1 (1) |

   A variant that breaks after ten good days (5 → 15 %) is found 37, 3, 2 and 10 hours later. The price is a slow promotion: an equal variant
   is shown within one point of control in 14 days in 5 to 22 % of the experiments at 95/5, in over 99 % from 200/200 on. A small
   canary needs a wider `nonInferiorityMargin`. Runs of one sticky thread or owner are taken as independent; they are not quite,
   which makes the evidence surer than it should be where few subjects make most of the runs. An hour is read
   once nothing can change it any more. The rollups count a run in the hour it ends, so an open pause of an earlier hour changes
   nothing there but its stalled runs (item 5), which are compared later; a run a crashed instance did not count is counted ten minutes later or more, so an hour waits 15 minutes after its
   end. `maturityLag` (1 h, from the end of the hour; one below the 15 minutes changes nothing) holds back an hour while pauses are open at its end (all that opened up to it minus all that closed).
5. **A guardrail rolls back its variant alone.** Executions the framework holds (ADR-0040; a person's pause is none) and spend are
   counted and act at once. A hold the variant caused (`restored-value-invalid`, `model-snapshot-mismatch`) counts against
   `maxHoldCount` (default 0) at once: only another build lifts it, and none may take a tree pinned to the variant's. Any other counts while it waits for a
   person: one the hold policy lifts by itself does not until its `maxAttempts` are spent, and `variant-unavailable` never does — a dead worker is no fault of the variant. A rate acts only on what is
   certain of it: worse than control; error over `maxErrorRateDelta`, or grossly over `grossErrorRateDelta`; spin, guardrail
   blocks, stalled pauses; the share of runs slower than `maxP95ExecutionLatencyFactor` times control's p95 — all on
   `guardrailMinRuns` runs in hours control ran too. **A stalled pause is compared within its cohort**: of the runs that asked a pause in
   an hour, or ended in it and never asked one (`pauseCohortRuns`), how many had a pause of that hour that waited past its reminder or
   `stalledPauseAfter` (`stalledPauseRuns`, a run once however many of its pauses wait). Both are counted in the hour of the asking, so a reweight between the asking and
   the stall moves neither against the other, and a variant whose every run hangs has a cohort though none of its runs ends. An hour
   is compared `stalledPauseAfter` (24 h) and the 15 minutes after its end; the 20 runs are of the cohort. A pause whose reminder comes later than
   `stalledPauseAfter` is added to its hour when it stalls, on both sides alike. More than `maxFailedRunRate` of the runs failed needs no control. A
   build with no live worker past `targetBuildOfflineGrace` is `offline_build`; a profile roots wait for and no worker can run, as long,
   is `profile-unavailable`. **That nobody can needs proof, not a queue that stands still**: every live worker that could take the
   variant's roots (a primary one; of the pinned build when there is one) tried the profile, failed and says so with its beat
   (`BuildBeat.unavailableProfiles`), at every look of the whole grace; a gap of three minutes between two looks starts it again. A worker
   tries a profile it failed to build again each minute by itself, so a busy one never repeats an old failure. One that is busy, whose
   tenants are at their caps or that never tried counts as able: the variant's roots then wait, and `app.experiments.status` shows since when. The variant gets weight 0 and `aborted-by-guardrail`, its slots go to control and only its queued roots
   are released, as plain roots (`releasePinnedBuildForExperiment(experimentId, variantId)`). One that
   comes into the queue after that — routed just before the abort, or put back for a worker that died — is released at the next sweep of any
   worker. Siblings run on. The queue wait (a cold start's) is never read.
   Runs with no control beside them are the verdict `no-control-data`, and a cost nobody recorded is unknown, not 0: neither is
   ever a promotion. Execution times are told apart up to 24 hours (`LATENCY_BOUNDS_MS`, sixteen edges the rollups of #1664 and the
   experiments share). A p95 beyond the last edge, the variant's or control's, or of runs more than a twentieth of which have no
   recorded time, is unknown: `execution_p95` cannot see it, so nothing is promoted on it, whatever the objective
   (`latency-unknown`).
6. **Promotion.** A variant is fit when it is non-inferior within the margin with enough runs, no dearer and no slower by the
   objective, and has had its weight for `minObservationWindow`. All of that is read from the hours that began since it has this weight:
   what it did at another weight promotes nothing, and still rolls it back. So every step and every reweight collects
   `minRunsPerVariant` and the proof anew. A variant with weight 0 is never marked, stepped or promoted by the monitor, whatever its pinned threads show. `ManualGate` marks it `ready-to-promote` (a new weight takes the mark
   away, and so does the first look whose figures do not carry it any more: `gate` never answers by an old verdict); `AutoProgressive` moves it to the next of its `stepsBps` and promotes it after the last. The promoted variant has the
   whole ring **until the experiment is closed**: deploy it as the default, then close; a new split of the workflow is refused
   until then, and a winner nobody can run any more is aborted like any variant. Of a shadow mirror only the decision is recorded.
   An experiment past `maxDuration` is `isStale`. The monitor reads every experiment; one it cannot read or change stops no other.
7. **A worker claims only what it can run.** A canary (`canary: true` or `AGBOSS_CANARY=true`) takes only its own build's roots (`RootClaimEligibility.pinnedOnly`), whatever
   build queued them; no worker takes a root of a profile it cannot build (`withoutProfiles`), and nothing behind that root waits. A
   pin its own build cannot start is released (`releaseUnstartablePins`), and `queuedOfVariants` shows what waits.
8. **A profile variant runs on a workflow set of its own.** Every candidate profile is assembled before the experiment (or an
   added variant) is written — an unknown, invalid or store-changing profile is `experiment.invalid`, nothing written. The set is
   built with the first root an instance claims for it, kept by profile name, and closed once no open experiment names the
   profile. It is no second instance: it runs on its host's stores, log, observers, build and step slots, and only its
   configuration is its own, so the config hash, the snapshot hash and a replay are the profile's. The candidate profile is
   layered over the profiles the instance runs with. A tree stays on its set through every recovery, answer and queued child. A worker that cannot build a set leaves the profile's roots to others — it tries again a minute later — and never runs one on control under the variant's name.
   **The assignment is kept with the execution tree** (`@agboss/experiment-assignment`), not looked up again: only an instance with that build and
   that profile moves the tree, in a recovery sweep as in an answer, and a queued child names both in its `entryKey`, so no other worker
   claims it. A root that is pinned to a build names no build as the one that took it last until its own takes it: an instance that only queues it may be of a newer rank (a primary redeployed beside the canary), and its name would refuse the canary its own tree (ADR-0043). Any instance records a person's answer; the tree goes on where it can. A canary moves no tree
   that is not pinned to its build: a primary's tree answered at a canary goes on with a primary worker, and one that no primary build alive can continue is held (`no-compatible-build`, ADR-0043) though a canary of its
   build is alive. An instance's beat says whether it is a canary (`LiveBuild.canaryInstances`). When no instance can run its variant any more — by the same proof: a tree a dead worker
   left waits for a busy one —, the tree is put under a framework hold (ADR-0040, reason text `variant-unavailable`) after two minutes, listed by `app.listHeld`, and never moved to control
   silently. `app.cancel` ends it on any instance.
9. **A shadow is a queued dry run (ADR-0046) that gives way.** After the live root is queued, and without its caller waiting, each
   variant it falls to gets a root of its own (`isShadowDryRun`) that holds one of the experiment's `maxConcurrentShadows` slots
   until it ends; with none free the shadow is dropped. It runs once — never retried, recovered or answered — and reads its
   thread as it was before the execution it mirrors. Its model calls never wait: they are shed at 80 % of `maxConcurrentCalls`,
   below 20 % of a minute's limit (`RateLimitPolicy.of({ shadowShedding })`), while the breaker is not closed and at the first
   429, with no retry, and they tell the breaker and the live queue nothing. After the first shed call the run sends no more.
   Every dropped shadow is counted (`agboss.instance.experiments.shadow_dropped`). A queued shadow waits at most `shadowQueueTtl` (an hour by
   default); a running one holds its lease and its slot for 30 s, renewed every 7.5 s, so a slot of a crashed worker comes back within
   half a minute and an aborted or erased shadow stops within one renewal.
   The application's observers hear nothing of a shadow, or they would count and send mirrored work as real; one that asks for it
   (`includeShadows: true`) gets events marked `isShadow: true`. The framework's own metrics and traces always record shadows, marked.
   Its children run in its process and are never queued: a dry run belongs to one instance (ADR-0046).
   **Only what the variant did itself is compared.** A shadow that gave way to live traffic (`rate_limit`, `circuit_open`), reached what
   a dry run cannot answer (`refused`: a service with no declared effect, for one), found its variant's `maxSpendUsd` spent (`spend_cap`),
   was stopped (`stopped`) or waited too long (`stale`) is in none of its variant's runs, failures or times, also when its flow took the
   error on a side path and finished: control never meets any of these. It is counted for the variant by its reason, among the error
   codes of the hour's rollup (`not-compared:<reason>`), and `app.experiments.status` shows it as `notCompared`. Too few compared runs are
   `collecting`: no decision, never a rollback.
10. **Shadow spend is apart.** `CostCategory.ShadowExperiment`, metered in the ledger scope
   `shadow-experiment:<experiment>:<variant>` that enforces `maxSpendUsd`; no production budget is opened, read or charged. The cap is read
   before a call and nothing is reserved, as in a production budget: the calls under way when it is reached are still paid, at most those of
   `maxConcurrentShadows` runs.
11. **Ended experiments go with their pins** `retention.experiments` (default 30 days) after their end.
12. **A shadow belongs to its source's tree.** It holds a person's input under an id of its own, so the queue saves it only while
   the source's tree and scope are clear of an erasure, in one transaction, and gives its tree the source's owner and thread: an
   erasure cancels, drains and erases it.
13. **Live work goes before a shadow, and a shadow costs no tenant anything.** A claim takes a shadow only when no live root is there
   that it may take, the longest waiting first. The tenants' share (ADR-0045) is of live work: a shadow's claim charges no tenant,
   moves no virtual time, adds no waiting share, takes no place under `maxConcurrentPerTenant` or `maxConcurrentPerTenantOnInstance`
   and is held back by neither. `countByStatus` counts live roots, with `queuedShadows` beside them, so a scaler starts no worker for
   mirrored work; the gauges are `agboss.cluster.shadows.queued` and `agboss.cluster.shadows.oldest_queued.age`. The children of a
   shadow never enter the child queue: a dry run stays on its instance, inside the one step slot its root claimed.
14. **Only `app.enqueue` takes part.** A direct `app.execute` and the root of a `@Schedule` stay on control: they are in no arm and are not mirrored; whoever creates an experiment is told.
   **A root is in one split**, the oldest that covers its tenant and has not ended. A younger one that overlaps it is accepted and gets none of the
   shared roots until then; `create` warns of it and names the experiment that takes them.
15. **An operator moves an experiment through one door.** `app.experiments` creates, lists, shows, reweights, steps, promotes, aborts,
   closes and gates; `agboss experiments` is the same on the command line, opened as an operator's read that registers no build and
   runs nothing. The input is closed: an unknown field or a rate outside 0 to 1 is `experiment.invalid`, for a misspelt guardrail
   guards nothing. `gate` answers from what the experiment has decided, by exit code: 0 promote, 5 rollback, 8 while neither is
   decided, so no pipeline promotes for lack of an answer.
16. **One instance monitors at a time, and what nobody holds is refused.** Each instance with a background role tries for one slot
   (`RateLimitRepository`, `@agboss/experiment-monitor`) every 30 s; the one that has it looks at every experiment every 30 s, in the
   background of its timers. A canary looks only when nobody has for 90 s, and gives the slot back after each look: new code judges
   itself only while no other worker is there. The slot is freed by a stop and runs out 90 s after a crash. It
   saves work and is no fence: two that look at once change each experiment by compare-and-set, once.
   While no instance looked for 90 s, an experiment or an added variant that asks for a guardrail, a split's cap or a promotion by
   itself is `experiment.not-monitored`, and nothing is written; so is a guardrail on a rate, or a
   promotion by itself, in an application whose `reflection` is disabled: nobody sees how its runs go.
   `app.experiments.status` says `isMonitored`, and `agboss doctor` names an open experiment that is not.
   A shadow's `maxSpendUsd` needs no monitor: it is the budget of its variant (item 10), one over every instance and restart when they
   share a ledger. The default ledger is each instance's own memory, and so is a cap kept in it: give a cluster a database storage.
17. **A split's cap is read from the ledger, and can be overshot by what is spent between two looks.** Every root of a variant, each of
   its passes and queued children charge the variant's account (`experiment-variant`, `experiment:<experiment>:<variant>`) beside the
   production budgets, as each call is paid; the rollups' sums, which come late and may be lost, never decide it. The account stops no
   call: the monitor aborts the variant at its next look, at most 35 s later, or about 125 s after the look before it when the
   monitoring instance crashed (90 s of its slot, then the next try). New roots go to control from then on; the ones that began run to
   their end. So the variant can spend its cap, plus its spend of that time, plus the rest of the runs under way. At 600 runs an
   hour of $0.05 each that is $0.29 between two looks and $1.04 after a crash, plus the runs under way. Where no instance
   monitors, none claims roots either: nothing is spent. A hard limit on one run is `@Budget`, not this cap.
18. **A run nobody counted is unknown, not healthy.** The root queue counts, by itself, the roots of each arm that ended
   (`endedOfExperiment`). Where it saw more end than the rollups counted, the missing runs of the variant are taken for failed and
   those of control for succeeded when a promotion is weighed; a rollback acts on what was counted. The report and the log name them. A
   root that rested at a pause ends in its record, not in its row, so it is in the rollups and not in that count: such rows can hide as
   many missing runs, never invent one. A mirror has no such count: nothing is promoted by it.
19. **Each rollup names its arm.** The recorder reads the tree's assignment when the run ends, before the tree forgets it; a run whose
   assignment cannot be read is not written as one of no experiment, it is missing (item 18). A shadow is counted under
   `isShadowDryRun`, leaves no sample, and is compared with the live traffic of its workflow since the experiment was created.
20. **A candidate profile cannot bring observers.** A profile changes settings of components, never which observers an application
   lists, so there is no such profile to refuse; one that changes the storage is refused.

## Consequences

- The stall guardrail speaks a day late: a promotion after the default 24 h window is made before most stalled pauses are known. Where people
  answer pauses, give `minObservationWindow` a day more than `stalledPauseAfter`.
- Two store contracts change for every store: the new `ExperimentRepository`, and the root queue's claim (`pinnedOnly`,
  `withoutProfiles`), releases, `queuedOfVariants` and the enqueue of a shadow.
- A canary is not proof of safety: it complements the pre-deploy gates and never bypasses them.
- A claimed shadow holds its step slot until it ends or is told to stop, so a live root that comes a moment later waits for the next
  slot: `maxConcurrentShadows` bounds how many slots the shadows of an experiment hold. When a variant is aborted, its queued shadows are deleted and their slots come back an hour later.
- A canary fires no `@Schedule` (#1615): a slot is control traffic. A build whose live workers are all canaries owns no schedule, so the
  stable build keeps them, or takes them back when the newer build comes back as a canary.
- All `/control/v1/experiments/*` routes delegate to `app.experiments`: `viewer` reads within its tenant reach, `operator` changes single-tenant `profile-split` and `shadow-mirror` experiments, and `admin` is required for `build-split` or `tenantScope: "*"` changes. `agboss experiments --remote` reuses the same command handlers, output, exit codes and `--json` envelope.
