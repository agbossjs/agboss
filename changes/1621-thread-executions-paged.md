---
section: Security
issue: 1621
---

**`GET /control/v1/executions?threadId=` is now bounded and paged** (#1621): it accepts `limit` (default `100`, valid range `1` to `MAX_LIMIT` `1000`) and a sealed `nextCursor` bound to `tenantId` and `threadId` over the existing `findAllByTenantIdAndThreadId` contract, rejecting invalid limits and mismatched/invalid cursors with `400 control.query-invalid` before querying the store. `agboss executions fork --remote <url>` follows `nextCursor` pages and fails closed (`records.unreadable`, exit 3) on invalid, empty, or repeated cursors. No migration.
