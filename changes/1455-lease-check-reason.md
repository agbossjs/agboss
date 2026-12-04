---
section: Breaking
issue: 1455
---

**An opt-out of the atomic lease check says why** (#1455, Decision 104): `LeaseCheck.WithoutDoubleChargeProtection` in a store's `static store` needs a non-empty `leaseCheckReason` — without one, assembly fails `[application.lease-check-not-atomic]` (exit 3); with one the store assembles, the start still warns (an error under `language: { warnings: error }`) and `agboss describe` prints the reason. `StoreDescriptor` is now a union: an opt-out carries a text `leaseCheckReason`, an atomic store takes none. P2 and P3 do not hold on an opted-out store. The rule-set policy reads "a minor release during `0.x`, a major one from `1.0`". Write: `static store = { backend, leaseCheck: LeaseCheck.WithoutDoubleChargeProtection, leaseCheckReason: "…" }`.
