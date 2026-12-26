---
section: Fixed
issue: 1664
---

**Masked anomaly preview redaction and history retention enforcement** (#1664):
`maskedPreviewOf` now merges `end.failedVisit` before building `heldValuesHidden`, so sensitive
tool arguments present only in the failed visit never leak into the preview when quoted in the
start input or output. Anomaly previews are now built only when execution history is kept (not when
`retention.executionRecords` is unset or a workflow sets `historyTtl: Ttl.None`), and
`ReflectionService.getSample({ showText: true })` drops previews past the workflow's effective
`historyTtl` (`min(workflow.historyTtl, retention.executionRecords)`) while leaving the structural
sample's expiry unchanged.
