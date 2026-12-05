---
section: Added
issue: 886
---

**A case can expect its last turn to fail** (#886, spec decision 105): `expectedError` on an eval case takes an error code (`"step.pause-expired"`) or the class that carries one (`StepError.PauseExpired`, `GuardrailError.Refused`, `LimitError.Budget`). The run passes when the last turn ends in an error with exactly that code; ending any other way, or in another error, is `execution.error-mismatch` (codes only, never text). It is exclusive with `expectedStatus` and belongs to workflow suites (`[eval.expected-error-invalid]`), and it is part of the case's protected surface and `caseHash`.
