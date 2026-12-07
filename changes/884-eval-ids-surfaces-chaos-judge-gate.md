---
section: Fixed
issue: 884
---

**Three eval suite isolation, surface, and chaos fixes** (#884): (1) isolated eval attempts now share one `SequentialIdGenerator` across a suite run so every run receives a unique `executionId` and `threadId` instead of colliding on `execution-1` in `agboss eval calibrate`; (2) `agboss eval surfaces` now includes `eval-suites/` in its source project so suite-level and case-level `@Judge` classes referenced only from `@EvalSuite` metadata are digested without listing them in `@Application({ providers })`; (3) `agboss eval run --chaos` now builds a separate non-chaos evaluation gateway so the Judge Gate and judge checks never receive injected chaos faults, which apply strictly to SUT model calls.
