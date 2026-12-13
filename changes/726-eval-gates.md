---
section: Added
issue: 726
---

**The eval discipline's last gates: `model-switch`, a limit per period and notifications** (#726). `agboss gate run
model-switch --base-profile <A> --candidate-profile <B> [--shadow-report <file>]` compares two profiles of one build: the
candidate's `agboss.shadow-replay` report first, at $0, against `gates.model-switch.shadow` (`maxNewErrorRate`,
`maxDivergedBoundaryRate`, `maxRouteChangedRate`, `maxJudgePassRateDrop` over `shadow-replay --judges`, `minReplayed`) — a
missing report is `gate.shadow-report-missing`, one of another profile, cut short, too small or committed to the
repository `gate.shadow-report-invalid` (exit 7) — then the suites under both profiles through `eval matrix`'s machinery
(no replay cache): a regressed case or cohort, a Pareto budget or `maxCostIncreasePct` passed is exit 5
(`eval.model-switch-regressed`). `maxSpendPerPeriod` (a gate's, or `eval.maxSpendPerPeriod` for every gate; `calendar-day |
calendar-week | calendar-month` or a rolling `48h` / `7d`) is kept in `spendStore` (`local-disk` under `.agboss/`, or `s3`
with the process's `AWS_*` credentials): one immutable reservation and settlement per run attempt (`GITHUB_RUN_ID`,
`GITHUB_RUN_ATTEMPT`), the stage's limits clamped to what the window has left, nothing left exit 8 at $0
(`eval.period-budget-exceeded`), an unreadable ledger exit 8 (`eval.spend-ledger-unavailable`), a limit with no store
`[gate.period-budget-needs-store]` (exit 7). `notify: { channel: github | slack | telegram, dedupeBy }` tells a failed gate:
on GitHub one issue per gate and suite, commented on while open; an inconclusive run (exit 8) is never told. Wiki:
Eval-Discipline. No migration.
