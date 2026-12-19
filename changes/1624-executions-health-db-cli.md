---
section: Added
issue: 1624
---

**An operator or a coding agent reads the kept executions, probes the application and migrates its database from the
CLI** (#1624): `agboss executions <list|get|audit|outbound|pending-outbound|feedback|export|stats>` — `list` returns
compact headers unless `--full`, `get --output <file>` writes a large trace to disk and prints only where, `export` and
`stats` are what they were; `agboss health [--probe readiness|liveness] [--fail-on-degraded]` (no build is registered in
the store; exit 4 when unhealthy); `agboss doctor`, the preflight of the variables, the state file, the schema and the
readiness in one report that never prints a secret; and `agboss db <status|check|migrate>` with the `online-safe` and
`stop-required` rules of the N-1 rollout (`db check --online-only` exits 6 when a step needs the instances stopped).
`agboss migrate db` still works and warns that it is `agboss db migrate`. No migration.
