---
section: Added
issue: 1471
---

**Store-author SPI for erasure and anonymisation** (#1471). `@agboss/core/stores` exports what a store outside the core needs to keep the same rules as the in-core SQLite and in-memory stores: `holdShiftChange`, `takenChange` (`HoldShift`), `compactedRecordOf`, `markedRecordOf`, `endedStatuses`, `heldCursorOf`, `heldCursorParsed`, `matchesSearch`, `ActorGuard` (`ActorGuardKeys`, `RewriteBook`, `RewriteRow`), `actorIdsOf`, `ActorShape`, `rewrittenActors` (`ActorMap`), `anonymisingMap`, `rootExecutionIdOf`, `DEFAULT_TENANT_ID`, `PiiKeyPurpose`, the data map readers `dataMapOf`, `dataMapProblemOf`, `blockKeyOf`, `lookupHashesOfOpen`, `selectorKeyOf` and the type `LatestByStepCheckpointSaver`, the erasure executors `erasedByMap`, `erasedOnSqlite` and `erasingOn`, and `StoreHoldPoint`. `ErasureInProgressError`, `EffectErasedError`, `ActorKeyMismatchError` and `ActorKeyMissingError` are exported from the root `@agboss/core` and from `@agboss/core/stores`.
