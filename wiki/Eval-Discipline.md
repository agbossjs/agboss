# The eval discipline: five gates

An application whose answers come from models changes in five ways: its code changes (a pull request), a change lands
(a protected ref), a version ships (a release), the provider changes the model under it (nothing in the repository
moves), and someone swaps the model or the provider on purpose (a model switch). Each has a gate of its own in
`gates.yaml` (#1464, #726), run by one command, `agboss gate run <trigger>`, which fails closed and keeps each layer's
exit code: 3 the language, 6 compatibility, 7 the project gate, 5 a regression, 8 an inconclusive run.

| Trigger        | When CI runs it                     | What it compares                                                             |
| -------------- | ----------------------------------- | ---------------------------------------------------------------------------- |
| `pull-request` | every pull request                  | the suites a change touched (`suites: affected`) against their baselines     |
| `protected`    | every merge into a protected branch | every suite against its baseline; attests the eval cache                     |
| `release`      | a release tag                       | every suite, the hidden holdout set, the build and its attestation           |
| `schedule`     | a cron, with no change of the build | every suite against its baseline: a regression is a suspected provider drift |
| `model-switch` | a change of a model or a provider   | the suites under the base and the candidate profile, and production replayed |

The baselines a gate compares with live in the repository — a ratchet whose loosening a person signs (#1466); a gate
never re-pins a baseline by itself. What a gate may spend per run is in its `eval:` lines (`maxSpend`, and always
`maxTokens`); what every gate may spend per period is in `maxSpendPerPeriod` (below).

## The model-switch gate

A model or provider switch is a change of a profile (`src/config/<name>.config.ts|yaml`), so the gate compares two
profiles of one build:

```yaml
gates:
  model-switch:
    tests: required
    eval:
      mode: stability
      suites: [support-eval-suite, refunds-eval-suite] # omitted: every suite
      maxSpend: 5 USD
      maxTokens: 2000000
      maxCostIncreasePct: 20
    shadow:
      maxNewErrorRate: 0.02
      maxDivergedBoundaryRate: 0.05
      maxRouteChangedRate: 0.25
      maxJudgePassRateDrop: 0.05
      minReplayed: 50
```

```bash
npx agboss eval shadow-replay --profile next --tenant acme --judges --max-spend 3 --report shadow.json
npx agboss gate run model-switch --base-profile prod --candidate-profile next --shadow-report shadow.json --json
```

In order, each stage fail-fast:

1. The language, compatibility, `gate check` and the tests, as on every trigger.
2. **The shadow verdict, at $0** (where `shadow:` is declared): the candidate's `agboss.shadow-replay` report
   ([Eval-Suites](Eval-Suites#production-traffic-through-a-candidate-agboss-eval-shadow-replay-1477)) — the share of kept
   production executions that failed anew (`new-error`), left the frozen world (`diverged-boundary`) or changed route,
   and with `--judges` each judge's pass rate on the kept outputs against the candidate's. A limit passed is exit 5
   (`eval.model-switch-regressed`). The report is evidence only when it is the candidate's: `--shadow-report` missing
   is `gate.shadow-report-missing`, and a report of another profile, cut short by its cap, with fewer replays than
   `minReplayed`, with no judge measured on both sides where `maxJudgePassRateDrop` is set, or committed to the
   repository is `gate.shadow-report-invalid` — both exit 7. The replay itself reads production history with
   credentials the gate does not hold, so CI runs it as a step of its own before the gate.
3. **The matrix** (where `eval:` is declared): the suites under both profiles on one meter, through
   `agboss eval matrix`'s own machinery (#1476) — the Judge Gate on each profile's models, no replay cache (a cached
   step of the base's model would stand for the candidate's). A case that regressed, a cohort past its tolerance, a
   Pareto budget, or the candidate's executions costing more than `maxCostIncreasePct` over the base's (the judges
   left out: they score both alike; a base that cost nothing makes any cost an infinite increase) is exit 5. A cap
   that kept either profile from finishing is exit 8: a profile that did not finish is never compared.

`result.modelSwitch` holds the profiles, the shadow verdict and the matrix report. `holdout`, `holdoutMaxAge`, the
replay cache and `suites: affected` (a switch of model touches every suite its models run, which no diff shows) are
refused on this gate (`gates.invalid`).

## A limit per period: `maxSpendPerPeriod` and `spendStore`

A gate's own `maxSpend` / `maxTokens` bound one run. Many runs — parallel pull requests, a schedule, re-runs of a
failed job — are bounded by a limit per period, the gate's own or the project's (every gate's runs together):

```yaml
spendStore: { kind: local-disk } # .agboss/eval-spend on a persistent runner
# spendStore: { kind: s3, bucket: acme-eval-spend, region: eu-west-1 } # runners that share nothing
eval:
  maxTokens: 2000000
  maxSpendPerPeriod: { maxSpend: 50 USD, maxTokens: 10000000, window: calendar-month }
gates:
  pull-request:
    eval: { suites: affected }
    maxSpendPerPeriod: { maxSpend: 10 USD, window: 7d }
```

`window` is `calendar-day`, `calendar-week` (from Monday) or `calendar-month` in UTC, or a rolling `48h` / `7d`. A
limit names `maxSpend`, `maxTokens` or both. A limit with no `spendStore` is `[gate.period-budget-needs-store]`
(`gate check`, exit 7). The `s3` store reads `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and `AWS_REGION` without
`region`) from the trusted process; no secret is ever written in `gates.yaml`. A `local-disk` folder is under
`.agboss/`, which the project policy never signs and git never tracks.

How a run spends from it, before its first model call:

1. Every record of the window is read; a record that cannot be read is `eval.spend-ledger-unavailable` (exit 8) — a
   ledger that cannot be summed never reads as zero.
2. Nothing left in any limit is `eval.period-budget-exceeded` (exit 8) at $0.
3. The stage's own limits are clamped to what the period has left, and a **reservation** of that much is written —
   a file (or object) of its own, `<YYYY-MM>/<time>-<GITHUB_RUN_ID>-attempt-<GITHUB_RUN_ATTEMPT>-<uuid>-reserved.json`,
   created once and never overwritten: a re-run of a failed job writes beside the first attempt, never over it.
4. The ledger is read again: two runs that reserved at once and do not both fit — whichever sees the window past its
   limit backs off at $0 (exit 8). Each run writes before it reads again, so of two racing runs one always sees the
   other.
5. The stage runs; its meter stops it at the reservation (exit 8, `eval.budget-exceeded`), so the period is never
   breached. Then a `-settled.json` record says what it spent. A run that dies first — a crash, a kill — keeps its
   whole reservation counted: the ledger counts more than was spent, never less.

The hidden holdout set has its own monthly query budget (`holdoutBudget`) and is not drawn from this limit. A
`@DatabaseStorage` ledger is not built yet: `local-disk` and `s3` are the stores.

## Telling someone: `notify`

```yaml
gates:
  schedule:
    eval: { maxTokens: 2000000 }
    notify: { channel: github } # dedupeBy: gate-and-suite (default) | none
```

A gate that fails tells its channel; the gate's verdict and exit code stand whatever the channel answers (a
notification that cannot be sent is a warning). Under `--pr` nothing is sent: the policy read there is the pull request's
own, and a channel is a side effect of the trusted gates only (a warning says so). An inconclusive run (exit 8: a cap, a judge the Judge Gate did not
trust, a hidden set out of reach) is never told: it is no regression, and on a schedule no drift.

A failed gate is told in the job summary as well, with no channel to set up (#1629): `agboss gate run` appends a Markdown
verdict to `$GITHUB_STEP_SUMMARY` — the failed cases with their `FailureAttribution` and the command that settles each, and
the approvals that held the gate — built from names and codes only ([CI](CI#the-job-summary)).

- `github` — one issue per gate and suite (the suites that regressed, else the stage that failed), labelled
  `agboss:drift` on a schedule and `agboss:gate` elsewhere, found again by the marker
  `<!-- agboss-drift:schedule:<suite> -->` in its body: a later failure comments on it while it is open, and opens a
  new one once it is closed. `dedupeBy: none` opens one per failure. Needs `GITHUB_TOKEN` (issues: write) and
  `GITHUB_REPOSITORY`; `GITHUB_API_URL` for GitHub Enterprise.
- `slack` — one message per failure to `AGBOSS_NOTIFY_SLACK_WEBHOOK`.
- `telegram` — one message per failure through the bot `AGBOSS_NOTIFY_TELEGRAM_TOKEN` to `AGBOSS_NOTIFY_TELEGRAM_CHAT`.

The text says the gate, the stage, the exit code, the error code and its message, and the CI run's link — never an
input, an output or a model's text. `result.notified` says what was opened and commented on.

## CI

`agboss create` writes `gates.yaml` with the four triggers and, commented out, the model-switch gate, a period limit
and a notified schedule; the pull-request workflow is `.github/workflows/agboss-gate.yml` ([CI](CI)). A model-switch
workflow runs on a pull request that changes `src/config/**`, with the shadow replay as the step before the gate.

## Comparison with Promptfoo, DeepEval and Langfuse

Where these gates differ from the CI gates of Promptfoo, DeepEval and Langfuse, with a source for every cell and the date it was verified, is written down in [docs/comparison.md](https://github.com/agbossjs/agboss/blob/main/docs/comparison.md).
