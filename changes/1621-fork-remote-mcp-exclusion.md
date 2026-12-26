---
section: Security
issue: 1621
---

**`agboss mcp-cli --remote` no longer exposes `agboss_executions_fork`** (#1621): `executions fork --remote <url>` executes the project's application locally, so it is now marked `executesLocally: true` on its command spec, excluded from `remoteCommandsOf`, and refused with `remote.command-unsupported` (exit 2) when `context.io.remote` is set before opening any local surface. No migration.
