---
section: Added
issue: 1843
---

**Declared price reservation for outbound calls** (#1843): `Idempotency.sendOnce` accepts an
optional `costPerCall` (and `@A2AAgent({ costPerCall })` forwards it). The declared price is
stored on the pending intent, stays reserved against `@Budget` across restarts, takeovers, pauses,
holds, cancels, and child executions, is booked once under a deterministic ledger id when settled
or reconciled as executed, and is released when not executed.
