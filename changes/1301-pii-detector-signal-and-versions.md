---
section: Fixed
issue: 1301
---

**PII detection models forward the step `AbortSignal` and are included in version hashes** (#1301): `modelDetectionOf` now passes the active frame's `AbortSignal` into `model.invoke(...)` on both the initial call and the follow-up ask (still omitting run trace callbacks so raw text never reaches trace spans). `executionVersions().modelVersion` now includes model-backed PII policies (their resolved `model` and `modelProvider`, including inherited ones from `inChain`), and `piiPolicyFingerprint` (`configHash`) now includes `modelProvider` when declared on a policy. Workflows without model-backed PII policies keep their existing `modelVersion` and `configHash`.
