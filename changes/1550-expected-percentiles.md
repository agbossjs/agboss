---
section: Added
issue: 1550
---

**Expected cost and latency by percentile beside the worst case** (#1550): every ended root execution's history
record keeps an `ExecutionTreeSummary` (`treeSummary`: the whole tree's spend and tokens, `activeDurationMs` — wall
time without the union of its pauses —, `wallDurationMs`, `pauseWaitMs`, build, snapshot and profile; numbers only,
kept by a payload compaction, none in a store column) and each instance keeps the latest 1,000 per start in memory.
`app.executionExpectations(query?)` and `agboss executions stats [--window 7d] [--max-samples 1000]
[--build current|<id>|all] [--profile] (--tenant <id> | --all-tenants) [--output <file>]` report the p50, p95 and p99 of
the active time, wall time, output tokens and spend of the finished runs of each `(workflow, start, profile,
snapshot)` — a percentile below 10, 20 and 100 samples is `null` / `unknown (n=…, need ≥…)`, never extrapolated, and a
failed or cancelled run is counted apart. `agboss check --stats <path>` and `agboss describe --stats <path>` (an
`executions stats` file, an `executions export` JSONL or an eval baseline / run) print the rows under `Worst case of
one <start> call` with the share of the worst case, and `[stats.mixed-builds]` for a file of another build; without
`--stats` they read nothing but the source. `@Workflow({ softLimits })` / `@Application({ defaults: { softLimits } })`
(`exceedP99Factor`, `maxExpectedDuration`, `maxExpectedOutputTokens`, `maxExpectedUsd`, `markAnomaly`) mark a finished
run past `p99 × factor` (from 100 samples) or a ceiling — `execution.soft-limit-exceeded`, the observer hook
`onExecutionSoftLimitExceeded`, the counter `agboss.instance.executions.soft_limit_exceeded`, the anomaly
`soft-limit.p99-exceeded` — and never fail a run; `[soft-limits.invalid-threshold]`. New histograms
`agboss.instance.executions.{active_duration,output_tokens,spend}`, a non-degrading `execution-expectations`
readiness component, and the opt-in eval-only gate lines `maxLatencyP95IncreasePct` / `maxCostP95IncreasePct`
(`eval.percentile-regressed`, exit 5). Hard bounds are unchanged. Stores need no change: the summary lives in the
record's JSON.
