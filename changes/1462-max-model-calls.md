---
section: Breaking
issue: 1462
---

**A component that asks its own model bounds its calls: `maxModelCalls`** (#1462): a code `@Judge` that injects `JudgeChatModel` / `JudgeDecisionModel`, a code `@Arbiter` that injects `ArbiterChatModel` / `ArbiterDecisionModel` and a `@Tool` that injects `DecisionModel` declare `maxModelCalls`, a whole number from 1 — the model calls one `judge()`, one `@Arbitrate` method or one tool call may make (a component with no model of its own does not take it). Left out it is `[limits.max-model-calls-required]` (a type error for TypeScript); a value that is no whole number from 1 is `[limits.max-model-calls-invalid]`; the call past the limit throws `LimitError.Agent` (key `judges.<name>.maxModelCalls`, `arbiters.<name>.maxModelCalls`, `<tool>.maxModelCalls`) before any request is made. A `DecisionsDriver` provider takes `timeout` as every provider does. Migration: add `maxModelCalls` to each such judge, arbiter and tool.
