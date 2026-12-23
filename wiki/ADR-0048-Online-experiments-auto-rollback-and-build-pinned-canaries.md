# ADR-0048: Online experiments, per-variant auto-rollback and build-pinned canaries

Status: accepted for the local part (#1665; epic #1609). The `/control/v1/experiments` routes and `agboss experiments --remote`
wait for #1626. Builds on ADR-0045 (the durable root queue), ADR-0043 (resume across builds) and ADR-0046 (a dry run).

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
   instances answer alike. `"tenant"` keeps a whole tenant on one variant; `"execution"` writes no pin: a run is asked about once. A pin whose variant was aborted answers control at once. Pins carry the thread and owner an erasure
   reaches them by and are deleted by it.
3. **Every change is a compare-and-set on the record's `version`.** An operator's reweight and a guardrail's rollback racing on
   two instances both land: the loser reads the winner's record and decides again; after a few losses `experiment.conflict`,
   nothing written.
4. **Each variant is judged hour against hour.** The difference of a variant's rate and control's is the Cochran–Mantel–Haenszel
   weighted difference over the hours both ran in, so a change of weights never confounds a rate:
   `Δ = Σ w_b (x_v,b / n_v,b − x_c,b / n_c,b) / Σ w_b` with `w_b = n_c,b n_v,b / (n_c,b + n_v,b)`. Its variance is the Wald
   variance on the Agresti–Caffo adjusted rates `p̃ = (x + 1) / (n + 2)`, so an hour with no event still has one:
   `Var(Δ) = Σ w_b² (p̃_v,b (1 − p̃_v,b) / n_v,b + p̃_c,b (1 − p̃_c,b) / n_c,b) / (Σ w_b)²`.
   Holm's step-down across the variants and O'Brien–Fleming spending over the runs gathered keep the family-wise error at 5 %
   (measured 3.8 % on 1 000 seeded five-arm null experiments).
5. **A guardrail rolls back its variant alone.** Held runs and spend at once; error, spin, guardrail-block and stalled-pause
   rate differences and the p95 of the pure execution time (`endedAt − claimedAt`) once the variant has `guardrailMinRuns`; a
   variant significantly worse than control; a `BuildSplit` build with no live worker past `targetBuildOfflineGrace`. The variant
   gets weight 0 and `aborted-by-guardrail`, its slots go to control and only its queued roots are released
   (`releasePinnedBuildForExperiment(experimentId, variantId)`). Siblings run on. The queue wait (a cold start's) is never read.
6. **Promotion.** `ManualGate` marks a variant `ready-to-promote` when it is non-inferior within the margin with enough runs and
   window, no dearer and no slower by the objective; `AutoProgressive` promotes it (the whole ring, the others aborted). Cohorts
   younger than `maturityLag` with open pauses stay out of that denominator; an experiment past `maxDuration` is `isStale`.
7. **Canary workers claim only their own build's roots** (`RootClaimEligibility.pinnedOnly`).

## Consequences

- Two store contracts change for every store: the new `ExperimentRepository`, and `releasePinnedBuildForExperiment` /
  the claim's `pinnedOnly` on the root queue.
- A canary is not proof of safety: it complements the pre-deploy gates and never bypasses them.
- Open at this stage: the per-run profile of `ProfileSplit`, the shadow `ModelGateway` priority and the `shadow-experiment` cost
  category, the HTTP routes and the CLI.
