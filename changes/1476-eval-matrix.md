---
section: Added
issue: 1476
---

**`agboss eval matrix --profiles <base,cand…>` compares profiles across suites in one run** (#1476, part of #861,
prerequisite of #726): the same `@EvalSuite`s under a base profile and one or more candidates, on one `SpendMeter` shared by
every profile, suite, judge and variant (`--max-spend`, `--max-tokens`; the cap reached is exit 8, `eval.budget-exceeded`, and
a profile it cut short or never started is never compared). Prints and returns pass@k, pass^k, USD, tokens and latency p50 /
p95 per profile, each candidate's Pareto standing against the base and each cohort's pass rate, with `compareEvalRuns` per
suite; a diagnostic (exit 0, the regressions in `result.comparisons`) that reads and writes no baseline and no profile file.
Each profile's judges are verified on its own models (the Judge Gate's verdict cache is off for the matrix) and
`[judge.same-model-family]` is checked per profile. `modelFamilyOf` joins `@agboss/core/internal`. The `agboss-evolve` skill
documents it (Playbook 5). No migration.
