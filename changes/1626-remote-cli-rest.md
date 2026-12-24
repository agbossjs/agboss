---
section: Added
issue: 1626
---

**`--remote` for `agboss holds`, `steer`, `erase`, `snapshots`, `executions export | stats | watch` and `mcp-cli`** (#1626, ADR-0047): the same
commands and envelopes against a running instance's control plane. `agboss mcp-cli --remote <url>` serves only the operator commands,
with the URL and the token read once at its start and never from a call. A change that ran while the instance could not write its
audit entry warns on stderr and has `auditDegraded: true` in the envelope. `executions watch` is no longer an MCP tool: it follows an
execution line by line and not in one envelope, so a call of it failed or did not return.
Remote `executions stats` are the figures of the one instance that answered: the text, the result and the `--output` file name the
instance and the period. An application that keeps no execution records answers `records.not-kept` (exit 3) and not an empty export.
