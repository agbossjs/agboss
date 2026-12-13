---
section: Fixed
issue: 1559
---

**A service can depend on `RateLimitRepository` (and the child queue) and pass `agboss check`** (#1559):
the stores wait and fence on the runtime's clock (#884), which the application's container registers,
but the assembly check did not know it and refused the service with `[di.unregistered-token]
SqliteRateLimitRepository: "RuntimeClock"` — with the in-memory stores and the SQLite ones alike. The
check now knows the runtime clock; it stays internal (no public token: a component injects `Clock`,
the business time). No migration.
