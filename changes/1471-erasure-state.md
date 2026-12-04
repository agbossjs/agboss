---
section: Breaking
issue: 1471
---

**The lease store keeps the state of an erasure, and a claim carries its keys** (#1471, ADR-0037): `ExecutionLeaseRepository` has `openErasure`, `erasureJobOf`, `unfinishedErasures`, `claimErasure`, `saveErasureState`, `finishErasure`, `treesOfScope` and `markErased`; `claimExecutionId` takes the tree's `ownerId`, `threadId` and (for a child) `rootExecutionId`, records them on the tree's `agboss_tree_fences` row (new columns `owner_id`, `thread_id`, indexed) and is refused with `ExecutionError.ErasureInProgress` (`execution.erasure-in-progress`) while an unfinished erasure blocks the tenant, owner or thread, in the claim's own transaction. A job names an actor only by the one-way hash of its id. In-memory and SQLite stores; the SQLite schema is version 103 and a file of an earlier build is refused and must be recreated. Breaking for a lease store written outside the core: implement the eight methods (the PostgreSQL, MongoDB and Redis stores follow). For the Upgrade Guide.
