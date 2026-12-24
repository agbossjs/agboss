---
section: Fixed
issue: 1851
---

**A hold of a reason this build does not know is a hold** (#1851): on SQLite an execution that a newer build held for a reason added later
read as not held, so an older build would have gone on with it. It now reads as held with `HoldReason.Unrecognised` (`unrecognised`), and
`app.listHeld`, `agboss holds list` and the hold itself carry the recorded word (`recordedReason`). Such an execution is escalated as any
other and lifted or cancelled by an operator only, never by the hold policy: an `autoLift` or a `ttl` for it is refused at
assembly (`[hold-policy.action-on-unrecognised]`), and the instant at which the newer build acts next stays as that build kept it (until a newer build plans it, a pool of older builds does not scale to zero). After a lift it goes on as after any other, at
the operator's word: this build cannot check whether the cause is gone. For authors of a store: read the word with `holdReasonOfWord`
from `@agboss/core/stores`, and list `HoldReason.Unrecognised` as every word outside `KNOWN_HOLD_WORDS`; two cases of the lease contract
prove it.
