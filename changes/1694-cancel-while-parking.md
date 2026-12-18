---
section: Fixed
issue: 1694
---

**A cancel that lands while an `Immediate`-paused holder is parking undoes the tree once, never refused** (#1694): the
holder of a tree an `Immediate` pause (or the framework's hold) fenced ended a cancelled tree under its own fenced token,
so every write of the undo was refused as the pause and the cancel ended in `ExecutionError.CompensationFailed` ("its tree
is being paused"). Whether it happened depended on when the cancel reached the tree, not on any guarantee. Now a holder
whose token is at or under the tree's `fencedThroughToken` never undoes under it: at rest it releases its lease and the
tree is ended on a lease taken anew, above the fence; a run that a cancel (or a failure) ends while it is fenced parks as
the pause, and the same end runs at its rest. No API or store contract change, no migration.
