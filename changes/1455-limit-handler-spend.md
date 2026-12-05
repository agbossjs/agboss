---
section: Breaking
issue: 1455
---

**A limit's handler cannot spend through the `deps` of its actions either** (#1455 S7, #1453 decision 43): `[graph.limit-handler-uses-model]` now also refuses an `@Action` on a side path that can catch a `LimitError` when the action reaches, through its `deps` and theirs to any depth, an `@Agent`, a model `@Router`, `@Judge` or `@Arbiter`, an `@A2AAgent`, a priced `@McpServer`, a model-reranked `@Rag`, `DecisionModel`, a judge or arbiter model, `SpendRecorder` or a service that injects one of those. Before, only the nodes of the path were checked, so S7 was false for a spending action. A `@WorkflowFinish` has no `deps`, so it has nothing to walk. Migration: end the side path with an action that spends nothing, or catch a narrower class.
