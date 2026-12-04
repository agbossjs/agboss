---
section: Added
issue: 865
---

**Kept executions are scored without re-running a model, and old payloads are compacted** (#865):
`agboss eval score-traces [--suite <name> | --workflow <name> | --all] (--tenant <id> | --all-tenants | --records <export.jsonl>)`
scores the kept executions against the checks of `@EvalSuite`s: the suite's `tools` expectations and its code
judges at $0 on every execution; a model judge only on the `--sample` of executions (the same executions on every
run), only under `--max-spend` or `--max-tokens`, and only through the Judge Gate (an unreliable judge stops the
command, exit 8; the cache and `judgeGateTtl` are those of `eval run`). The output is structure (counts, check
names, execution ids); the reason a check failed only with `--show-text`, in an envelope marked untrusted.
`--out` keeps every score as a JSON line, `--mark-anomalies` (live history only) marks an execution that failed a
check with the anomaly `score-traces.failed`. `ExecutionHistoryRepository` gains two methods a store outside the
core implements, with their cases in the store contract suite: `markAnomaly(tenantId, executionId, mark)` appends an
anomaly mark atomically (a code once; `false`, no row made, for a record it does not hold) and
`compactPayloadsBefore(cutoff)` strips the payloads of the executions that ended before the cutoff and have neither
feedback nor an anomaly mark — in one step with that check, so a record flagged by `appendFeedback` or `markAnomaly`
is never stripped, in either order of the race — and gives how many it compacted. A compacted record has
`payloadCompacted: true`: the header, path, spend, errors, finish, feedback and anomalies stay; input, output,
scope, steps, tool calls, retrievals, children, pauses, contexts, audit rows and outbound calls go. `eval mine-traces`
skips such a record and counts it in `skippedCompacted`. The SQLite schema is stamped `103` (`execution_history` has
`payload_compacted`): a file made by an earlier 0.1.2 build must be recreated. The retention sweep does not call
`compactPayloadsBefore` yet.
