---
section: Fixed
issue: 1626
---

**Control-plane body rejection, operator stream view, audit target and key-error status** (#1626): requests exceeding the
body bound (declared `Content-Length` or chunked stream) are refused with `413` and `Connection: close`, and the
connection ends once the `413` response is flushed instead of draining the unread body. Thread mutations (`cancel`,
`stop`, `pause`, `unpause`) record `anyOwner: true` in their `control.audit` target when requested, including when a
change is refused (only validated `threadId` and `anyOwner: true`, never invalid or forbidden values).
`GET /executions/:id/stream` now passes `view: "operator"`. Missing or mismatched actor anonymisation keys
(`erasure.actor-key-missing`, `erasure.actor-key-mismatch`) are answered with `500` (with `mayHaveRun: true` only when
raised during a started change), and `answerFor` preserves `cause` for coded refusals. No migration.
