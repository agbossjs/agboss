---
section: Added
issue: 1665
---

**Online experiments, the store** (#1665, ADR-0048): a new infrastructure contract `ExperimentRepository` (`@agboss/core/stores`;
in-memory built in, `SqliteExperimentRepository` on the SQLite file) keeps `1 control + 1..N canary variants` of an experiment as
a versioned record — `replace` is a compare-and-set, so two writers of one version never overwrite each other — and the sticky
pins that keep a thread, owner, tenant or execution on its first variant while weights move (`pin` is first-writer-wins). An
erasure of a thread, owner or tenant deletes its pins. The contract suite is `experimentContract`
(`@agboss/core/testing/contracts`, `StoreSet.experiment`). A store of your own implements `ExperimentRepository`; no migration
for an application that runs no experiment (the SQLite tables are pure additions).
