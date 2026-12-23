---
section: Fixed
issue: 1685
---

**A hung custom `@PiiPolicy` detector no longer wedges `execute()` outside the log pipeline** (#1685): the
observability mask (events for `@Observer`s, trace `traceData`, `result.record`, the stored start and finish
lines, an operator's reason, stream masking) walks each value under one deadline — the largest `timeout` of the
project's detectors, five seconds by default — so a stuck or throwing detector turns every string still to mask
into `<masked: the PII mask failed>` at once (no `N x 5 s`), the events and records keep their typed shape, JSON
stays valid and a late answer or rejection is swallowed. At the model boundary a detector (or a `PiiRefusal`
text) that does not answer within its `timeout` refuses the call with `PiiError.DetectionFailed` — the
placeholder never reaches a prompt — and the tree's lease is released. No migration.
