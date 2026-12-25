---
section: Added
issue: 1878
---

**A step that takes its process down each time is no longer started without end** (#1878): an execution whose process died, or hung past its
lease, three times with nothing finished in between is held (`HoldReason.TakeoverLimit`), never failed, since its last step may have taken
effect. `@Application({ recovery: { maxTakeovers } })` sets another number, `false` no limit. An orderly stop, a pause and a tree that only waits
never count; a child on another worker or in a process of its own is counted by itself, and its whole tree is held. Any finished step, branch or
turn of an agent, and `app.liftHold`, begin the count anew. A root whose worker dies before its first checkpoint counts as well, and so does a
process that dies while it reads the tree or while it undoes it: a tree held in its undo keeps the undos it owes. `detail` of `app.listHeld` and
`agboss holds list` name the step and the number of deaths. A queued child of a held tree starts no step. A takeover that
an outage of a store explains is not counted (`execution.takeover-spared`), up to ten times the limit (`HoldReason.TakeoverCeiling`): the
instance that takes over saw another call to a store fail, or the last holder, alive, wrote down that it gave its lease up for a store it could
not reach. A holder that stood still itself, because a step blocked its event loop, writes nothing and counts, and so does one
whose fenced effect ran out of the store's time limit because of its own work (half of the limit or more). So a long work during an outage counts once per lease;
the hold's `detail` then says that the work was too slow, and what to do. The log warns from the second
takeover without progress on (`execution.taken-over-again`).
