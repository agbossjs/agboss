---
section: Breaking
issue: 1463
---

**A judge and an arbiter name the kind of model their code calls, and assembly checks it** (#1463): `JudgeModel` and `ArbiterModel` are removed. A code judge or arbiter that asks its own model injects `JudgeChatModel` / `ArbiterChatModel` (`invoke`, a chat model) or `JudgeDecisionModel` / `ArbiterDecisionModel` (`decide`, a decision model), so a call of the other kind does not compile. A provider of the other kind is `[model.incompatible-provider]` at `agboss check` and at assembly, naming the judge, the model and the provider's kind, instead of `ConfigError.ModelKind` on the first answer; the error stays as the run-time check for plain JavaScript and casts. A judge or arbiter that injects both tokens is `[judge.both-model-kinds]` / `[arbiter.both-model-kinds]`. `ModelSettings` of a judge in `AgentsConfig` carries the optional `kind`. Declarative judges and arbiters are unchanged. Migration: `deps: [JudgeModel]` becomes `deps: [JudgeChatModel]` (or `[JudgeDecisionModel]` where the class calls `decide`), likewise for `ArbiterModel`.
