---
section: Security
issue: 1763
---

**An operator's `app.unpause` with `anyOwner` runs the tree as its owner** (#1763): `app.unpause(threadId, { actor, anyOwner: true })` continued the tree with no `ownerId`, so the steps after it read `executionContext.ownerId` as `undefined` (per-user tools, memory and authorization saw no one) and a child launched afterwards was missed by `eraseData({ ownerId })`. The unpause now looks the thread's owner up, as a resume, a recovery and an expiry do; the operator stays the status history's actor. No migration.
