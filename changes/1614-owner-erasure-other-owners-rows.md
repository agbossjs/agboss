---
section: Fixed
issue: 1614
---

**An owner's erasure takes no row of another owner** (#1614, #1471): in the in-memory stores, `app.eraseData({ tenantId, ownerId })` also
erased the A2A tasks, direct messages, idempotent effects' results, outbound calls and queued roots of another owner that lay in a thread the
erased owner holds. Such a row is now the erased owner's only when it names no owner. The execution history of another owner's
execution in such a thread went too: a history record names no owner, so it now goes with its execution's owner only. The SQLite store selected them this way already.
