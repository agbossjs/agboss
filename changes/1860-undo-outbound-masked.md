---
section: Fixed
issue: 1860
---

**An automatic undo's outbound call is sent when the application lists a PII policy** (#1860): the undo of a failed or
cancelled execution (`compensateWith`) had no mask for the request it stores, so its `Idempotency.sendOnce` was refused with
`outbound-call.unmasked` and the refund was never sent; one policy on any workflow was enough. Its request is
now stored masked by the policies of the workflow the undo belongs to, as its step's is, and the call goes out. A failed join's undo and
`Idempotency.runOnce` were not affected.
