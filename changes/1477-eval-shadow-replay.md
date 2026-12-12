---
section: Added
issue: 1477
---

**`agboss eval shadow-replay` replays kept production executions through a candidate build in a frozen world** (#1477, part
of #861): an `agboss executions export` (`--records`) or the live history, read-only (`--tenant`, `--all-tenants`), through
`--profile <candidate>` — every `@Tool`, `@Action`, `@Rag`, `@McpServer` call and MCP facade answers from a per-execution
cassette of what that execution did (a call it never made with those arguments halts the replay, `eval.cassette-miss`), A2A
and channel delivery never leave the process, each pause takes its kept answer, only a `@ModelProvider`'s own requests reach
the network (`eval.network-blocked`: `fetch`, `node:http(s)`, `net`, `tls`, UDP, DNS, a child process), the stores are in memory, the business clock is
pinned at each execution's start, and masked PII becomes deterministic surrogates under the project's salt (#885). Each replay
is a `ShadowDivergenceKind` — `matched`, `route-changed`, `diverged-boundary`, `new-pause`, `missing-pause`, `new-error`,
`resolved-error` — and the report (`agboss.shadow-replay`, structure only) adds the shifts by route and start and both sides'
USD, tokens and latency. A cap is required (`--max-spend` or `--max-tokens`, exit 2 without one); reaching it before every
selected execution ran is exit 8. Compacted, running and operator-stopped executions are skipped and counted. The
`agboss-evolve` skill documents it (Playbook 5). `shadowReplay` and the `Shadow*` types join `@agboss/core/internal`. No
migration.
