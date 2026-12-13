---
section: Changed
issue: 1552
---

**A cancel of a held tree is bound to its hold, in the lease store** (#1552): `ExecutionLeaseRepository.requestCancel`
takes a third argument, `CancelRequestOptions { expectedHoldEpoch? }`, and resolves a `boolean`. With
`expectedHoldEpoch` the cancel mark (and its status-history row) is written only while, under the row's lock, the tree
is held at exactly that epoch with no lift latched (`hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch =
:expected`); otherwise it resolves `false` and writes nothing. `app.cancelHeld` / `agboss holds cancel` and the hold
policy's `ttl` pass it, so a tree an operator or the policy lifted — or a later pass held again — is never cancelled by
a cancel decided on the hold before. Without the option it marks as before and resolves `true`. Migration for a store
of your own: accept the third argument (`CancelRequestArgs`), apply the predicate in the mark's transaction and return
whether the mark is set; the lease contract (`executionLeaseContract`) checks it. No column changes.
