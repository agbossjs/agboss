---
section: Added
issue: 1621
---

**`agboss executions fork --remote <url>`** (#1621 AC3): fetch the source execution (`GET /control/v1/executions/:id`) and its thread's earlier records (`GET /control/v1/executions?threadId=…&compact=false`) from a remote control plane and run the fork **locally** against this project's application as a dry run.

- `GET /control/v1/executions` accepts `?threadId=<id>` (single tenant, `compact` only; rejects `allTenants=true` and other filters with `400 control.query-invalid`, respects `403 control.tenant-forbidden` and `409 records.not-kept`).
- `--application`, `--profile`, and `--ephemeral` remain accepted with `executions fork --remote <url>` because the fork executes locally.
- `--remote` refuses `--live-effects` and `--records` (`usage.option-conflict`, exit 2) before making any HTTP request or booting the local application.
- Fails closed on auth (`401`/`403`), missing (`404` `records.not-found`), tenant mismatch, and unreadable records (`records.unreadable`, exit 3), deduplicates the source from the thread listing, and skips the thread query when the source is `running`, `payloadCompacted`, or `checkpointUnreadable`.

No migration.
