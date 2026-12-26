---
section: Fixed
issue: 1664
---

**Masked anomaly preview redaction and history retention enforcement** (#1664):
`maskedPreviewOf` now merges `end.failedVisit` before building `heldValuesHidden`, so sensitive
tool arguments present only in the failed visit never leak into the preview when quoted in the
start input or output. Every anomaly sample keeps its full expiry (`recordedAt + anomalyTtlMs`),
and a masked preview is stored only when it cannot outlive the run's execution history:
`endedAt + effectiveHistoryTtl >= recordedAt + anomalyTtlMs` (where `effectiveHistoryTtl` is
`min(workflow.historyTtl, retention.executionRecords)`). When history is unset, `Ttl.None`,
shorter than `anomalyTtl`, or feedback arrives too late for the preview to fit inside the run's
history window, `maskedPreviewPayload` is `null` (and the ended-run path skips building it).
