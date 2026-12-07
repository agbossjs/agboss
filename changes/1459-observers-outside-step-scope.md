---
section: Fixed
issue: 1459
---

**An `@Observer` is not held to the effect statements of the step that raised its event** (#1459): its hooks ran inside the step's component and `Idempotency` scope, so a telemetry or audit write (for example the ledger mirror of `onIdempotencyRun`) was refused and surfaced only as `observer.failed`, and inside `sendOnce` could have counted against the step's one external write. Every hook call now runs outside both; an observer that throws is still a non-fatal `observer.failed`. No migration.
