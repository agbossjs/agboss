---
section: Fixed
issue: 1626
---

**Control-plane request checks, operator stream view, audit target and key-error status** (#1626): requests whose
`Content-Length` exceeds the body bound are now refused with `413` before reading the body. Thread mutations
(`cancel`, `stop`, `pause`, `unpause`) include `anyOwner: true` in their `control.audit` target when ownership override
is requested. `GET /executions/:id/stream` now passes `view: "operator"` to the SSE writer instead of defaulting to
`"client"`. Missing or mismatched actor anonymisation keys (`erasure.actor-key-missing`, `erasure.actor-key-mismatch`)
are now classified as pre-write refusals when not raised after a write began, and answered with `500` (with
`mayHaveRun: true` only when raised during a started change). No migration.
