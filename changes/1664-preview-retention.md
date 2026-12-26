---
section: Fixed
issue: 1664
---

**Masked anomaly preview redaction and history retention enforcement** (#1664):
`maskedPreviewOf` now merges `end.failedVisit` before building `heldValuesHidden`, so sensitive
tool arguments present only in the failed visit never leak into the preview when quoted in the
start input or output. Anomaly previews are now built only when execution history is kept (not when
`retention.executionRecords` is unset or a workflow sets `historyTtl: Ttl.None`),
`ReflectionService.getSample({ showText: true })` drops previews past the workflow's effective
`historyTtl` (`min(workflow.historyTtl, retention.executionRecords)`), and on both write paths
(ended runs and feedback) any anomaly sample carrying a preview has its `expiresAt` capped to
`min(anomalyExpiry, recordedAt + effectiveHistoryTtl)` so the existing retention sweep deletes it in
time. Samples without a preview keep their anomaly expiry.
