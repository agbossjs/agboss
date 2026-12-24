---
section: Added
issue: 1609
---

**A queued root saved again while it is withdrawn is never answered as `erased`** (#1609). `rootExecutionQueueContract` has a case for it: two saves of one root beside its withdrawal answer `enqueued` or `replayed`. A `RootExecutionQueueRepository` of your own that loses its insert to a row that is withdrawn before it reads it makes the save again, a bounded number of times, and then rejects with `StoreError.Unavailable`.
