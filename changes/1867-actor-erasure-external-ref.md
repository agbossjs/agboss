---
section: Fixed
issue: 1867
---

**An actor's anonymisation removes the external reference of its closed pauses** (#1867). `eraseData({ actorId })` now removes
`externalRef` from every closed pause the actor answered or was assigned to: the pause, its trail and queued notices, the
answer log and the execution history. An open pause keeps its reference until it closes, also one that was moved from the actor to
somebody else, and the report names it. Repeat the request for an actor anonymised by an earlier version. **For store authors:** `ActorMap` has a new
member, `isErased`, and `erasureContract` has new cases for the reference.
