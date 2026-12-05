---
section: Fixed
issue: 1298
---

**A transport's settled usage is checked before the call is counted** (#1298): the `usage` a `complete()` answers and a
`stream()`'s `result` settles with must hold whole, non-negative token counts (not NaN, Infinity, a fraction, a negative or a
text; cached-token counts too when given) and a `cost`, when given, that is a finite non-negative amount. A malformed one is
the project's bug (`ConfigError.ModelProvider` naming `complete(request)` or `stream(request)`; a bad `cost` is `ConfigError.ModelCost`): the breaker is told nothing,
the rate-limit room is released, and no NaN tokens or garbage cost reach the ledger, the token caps or the budgets. A bad
`cost` used to fall through to the price table or fail later at the ledger. No migration.
