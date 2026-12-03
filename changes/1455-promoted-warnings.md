---
section: Breaking
issue: 1455
---

**Three warnings a guarantee rests on are errors** (#1455, #1453 decision 32): `[flow.committer-unreachable]` (S6: a `committedBy` no path reaches), `[limits.max-steps-below-worst-case]` (S5: a hand-set `maxSteps` below the worst case of a flow whose cycles are bounded; it is not reported again where `[limits.max-steps-too-low]` or `[limits.branch-exceeds-max-steps]` already refuses the bound) and `[a2a.unpriced-foreign-peer]` (an `@A2AAgent` that is no AGBoss application and has no `costPerCall`; it is now refused at assembly with the agent's other declarations, not logged at start). Migration: reach the committer or drop `committedBy`; raise `maxSteps` to the worst case the message names; set `@A2AAgent({ costPerCall: usd(…) })`, `usd(0)` for a free peer. `[application.lease-check-not-atomic]` stays a warning (open question in the report of #1455).
