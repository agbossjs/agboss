---
section: Changed
issue: 864
---

**pass^k may be `"unknown"` too, and `runs` is checked when the suite is assembled** (#864): `passAtK` and `passHatK` of a case are one type, `EvalPassOutcome` (`boolean | "unknown"`, replacing `EvalPassAtK`). After a failed run pass^k is `false` whatever was skipped; with no failure and runs skipped (the budget ended the case, `EvalStopReason.BudgetExceeded`) pass^k is `"unknown"`, and pass@k is `true` when a run passed, else `"unknown"` — never a false `true` or a false `false`. `compareEvalRuns` never reports `Regressed` or `Improved` from or to an `"unknown"`; the summary counts `passHatKUnknown`. **Breaking:** `EvalCaseReport.passHatK` and the compact baseline's `passHatK` are `boolean | "unknown"`, `EvalPassAtK` is gone. New rule `[eval.runs-invalid]`: `@EvalSuite({ runs })` is a whole number from 1.
