---
section: Added
issue: 871
---

**`agboss eval calibrate` adds `--traces`, `--labels <dir>`, TPR/TNR, and `--judge <J> --live`** (#871 AC3, decisions 69, 96 & 107): extends `agboss eval calibrate` to three modes:

- **Offline `--report <run.json> [--labels <file-or-dir>] [--judge <name>]`** (`$0`): now reports pooled `tpr` and `tnr` alongside pairwise Cohen's κ and accepts a directory of `.jsonl` label files (refusing symbolic links).
- **Offline `--traces <score-traces.jsonl> --labels <file-or-dir> [--judge <name>]`** (`$0`): joins `eval score-traces` judge verdicts with both standard `EvalLabel` lines (`executionId`) and `eval mine-traces --export-judge-labels` (`agboss.judge-human-disagreement`, matched via `pseudonymOf(tenantId, executionId)`) with zero unmatched drops.
- **Live `--judge <name> --live (--report <run.json> | --fixtures <path> | --traces <export.jsonl>) [--labels <file-or-dir>] [--max-spend <usd>] [--max-tokens <n>] [--profile <list>]`**: runs only the targeted `@Judge` (honoring `--profile` judge model/provider overrides) on recorded masked `judged` snapshots, `JudgeFixture` JSONL, or exported execution records at `$0` workflow/agent cost, metered by `SpendMeter` (`eval.budget-exceeded`, exit 8) and failing closed (`eval.calibrate-no-judged`, exit 8) when inputs are missing, compacted, or verdict-only.

Registers `eval.traces-not-found`, `eval.traces-invalid`, `eval.fixtures-not-found`, `eval.fixtures-invalid`, and `eval.calibrate-no-judged` for `agboss explain`. Public type additions (`@agboss/core/eval`): optional `tpr?: number` and `tnr?: number` on `EvalJudgeCalibration`. Internal additions (`@agboss/core/internal`): `calibrationLabelsOf`, `traceScoresOf`, `calibrateTraceScores`, `liveReportInputsOf`, `liveTraceRecordsOf`, `runLiveReportCalibration`, `runLiveFixturesCalibration`, `runLiveTracesCalibration`, `CalibrateBudgetExceeded`, `checkedJudgeOf`, `pseudonymOf`, `EvalSuiteMeta`, `LiveCalibrationOutcome`, `LiveReportInput`, `LiveReportInputsRead`, `LiveTraceRecord`, `LiveTraceRecordsRead`, `TraceScoreEntry`, `TraceScoresRead`.
