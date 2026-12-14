---
section: Added
issue: 1599
---

**`@agboss/core/stores` exports what a store author's saver and late-write refusal were restating** (#1599): `WRITES_IDX_MAP`
(LangGraph's own map of the special write channels to their negative write indexes, re-exported through the adapter, not a
second copy), the `LatestByStepCheckpointSaver` capability type (still on `@agboss/core/internal` too) and `erasedWriteOf`
with its `WrittenTree` argument (the `ExecutionError.Erased` a store throws for a late write into an erased tree, #1604).
Additive: nothing is renamed or changed, and `@agboss/postgres`, `@agboss/mongodb` and `@agboss/mysql` switch to them when
they repin.
