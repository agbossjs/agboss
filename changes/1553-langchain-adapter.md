---
section: Added
issue: 1553
---

**Supported LangGraph / LangChain versions, one adapter, tested on both ends** (#1553): `langchain-matrix.json`
declares the floor `@agboss/core` supports (`@langchain/core` 1.2.12, `@langchain/langgraph` 1.4.17,
`@langchain/langgraph-checkpoint` 1.2.0, `@langchain/openai` 1.5.13 — the package's ranges are `^<floor>`) and the
ceiling its lockfile resolves and pull requests run (core 1.5.4, langgraph 1.8.0, checkpoint 1.2.3, openai 1.8.8); a
nightly job runs the unit, checkpoint-conformance and fault suites on both, a weekly job opens a pull request that
moves the ceiling (never the floor), and a test keeps the README's supported-versions table equal to the matrix.
Every `@langchain/*` import of the core goes through `src/langchain-adapter/` (lint refuses one anywhere else).
`@langchain/langgraph-checkpoint` is now a direct dependency, and `@agboss/core/stores` re-exports the checkpoint
saver contract — `BaseCheckpointSaver`, `copyCheckpoint`, `emptyCheckpoint`, `Checkpoint`, `CheckpointTuple`,
`CheckpointMetadata`, `CheckpointListOptions`, `ChannelVersions`, `PendingWrite`, `RunnableConfig` — so a store
package writes its saver against `@agboss/core/stores` and names no `@langchain/*` package of its own (a store's
direct imports keep working). The root API names no LangChain type. `createApp` now loads the workflows' runtime with
the instance rather than with the root entry, which keeps the root's cold start within its module budget on
LangChain core 1.5.
