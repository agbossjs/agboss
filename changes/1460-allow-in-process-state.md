---
section: Added
issue: 1460
---

**`@AllowInProcessState({ reason })`: the one escape hatch of the statelessness check** (#1460 AC3, #1453 decision 79): a class decorator in the grammar of `@AllowAmbientEffects` — a reason that is never empty, recorded in the one allowance list `allowancesOf(cls)` (kind `in-process-state`), printed by `agboss describe` and `describe --json` (`effects[].allowances`, a service that says nothing but carries the allowance is listed too) and covered by `configHash`, so adding or removing it is a changed build. `agboss check` accepts the marked component for `[state.instance-field]`, `[state.static-field]` and `[state.module-binding]` — its fields, its statics and the module-level state it or a helper it reaches writes — and exempts nothing else: another component writing the same helper state is still reported, and no other rule is lifted. New public name: `AllowInProcessState`. No migration.
