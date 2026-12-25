---
section: Fixed
issue: 1925
---

**`app.resume` checks the build of an execution the store keeps no paused run of** (#1925): when a newer execution of the thread
waited and the older one's record said `running`, a build that may not continue the older one still did. It is now refused
with `ExecutionError.IncompatibleResume`, as with a stored paused run: before the answer is recorded, and the pause stays open.
When the build can be judged only after that, under the lease, the error has `isAnswerRecorded: true`: do not send the answer
again, a build that may continue the execution goes on with it. `channelRefusalOf` then gives `closed`, as `answered`.

**A cancel bound to a hold, and the cancel of an execution by its id, say that the undo is blocked when only a child workflow's checkpoint cannot be opened** (#1925): an
execution the store keeps no paused run of was refused with `checkpoint.unseal-failed`; it is now
`ExecutionError.HoldUndoBlocked`, as when the root's own checkpoint cannot be opened.
