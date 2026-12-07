---
section: Breaking
issue: 863
---

**The turn-scoring store contract is gone** (#863, spec decision 109, clean slate): `ExecutionRecordRepository` no longer has `saveScore`, `meanScore`, `summary`, `unscored`, `byVersion` or `recentOriginals`; the types `VersionScore` and `OriginalsStore` are removed from `@agboss/core/stores` and `@agboss/core`; `EvalDeps` has no `judge` field; the SQLite turn store drops the `scores` table (a database made by 0.1.1 keeps its old table unread; 0.1.1 data is not migrated). **Store follow-up:** a store of your own, PostgreSQL, MongoDB and Redis drop the six methods and the table or collection that held the scores; nothing replaces them: judge quality lives in an `@EvalSuite` and its signed baseline.
