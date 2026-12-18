---
section: Fixed
issue: 1694
---

**A holder an `Immediate` pause fenced never undoes under its fenced token, and never turns a failure into a pause** (#1694):
a cancel that landed while an `Immediate`-paused holder was parking ended the tree under the holder's own token, which the
pause (or the framework's hold) had fenced, so every write of the undo was refused as the pause and the cancel ended in
`ExecutionError.CompensationFailed` ("its tree is being paused"). Whether it happened depended on when the cancel reached the
tree, not on any guarantee. Now a holder whose token is at or under the tree's `fencedThroughToken` never undoes under it.
At rest, a cancelled tree is ended on a lease taken anew, above the fence. A run that a cancel or a failure ends while its
holder is fenced marks the tree's undo under way (`@agboss/unwinding`, durable), writes no record and is not announced as a
pause; at its rest the tree is ended on a lease taken anew — the undo run once, the record `cancelled` or `failed`, the
caller rejected with its failure — and the failed step is never run again. Only a tree the framework holds, or whose
checkpoint cannot be read, is parked: the take after the lift (or the recovery sweep) ends it the same way. A fence that
cannot be read counts as none for a pass's undo (it runs as before, the store refusing it if the tree is fenced). No API or
store contract change, no migration.
