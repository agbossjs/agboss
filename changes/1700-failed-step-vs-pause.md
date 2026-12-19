---
section: Fixed
issue: 1700
---

**A step that already failed is no longer turned into an `Immediate` pause at its error write** (#1700): a step's failure is
written to the checkpoint before its run ends, and that write renews the tree's lease first. When an `Immediate` pause had
landed meanwhile (on any instance), the renewal's look found it and aborted the run, and LangChain's stream drops a rejection
that comes after its signal's abort. So the run rejected with the pause, its failure was lost, the tree parked and
`app.unpause` ran the failed step again, outside its retry policy (a charging step charged twice). Now each graph node's
failure is kept for its run as long as the run's signal is not aborted. A run that the pause aborts after such a failure ends
with that failure, under the #1694 rules: it marks the tree's undo under way (`@agboss/unwinding`, durable, whatever the
workflows declare), writes no record, and is not announced as a pause. At its rest the tree is ended on a lease taken anew
above the fence: undone once, the record `failed`, the caller rejected with the failure. The failed step never runs again. A
tree the framework holds is parked held with the mark, and the take after the lift (or the recovery sweep after a crash) ends
it the same way. A cancel or a stop found with the pause still outranks the failure. A step that fails only after its run was
aborted by the pause was interrupted, not failed: the tree parks and `app.unpause` runs it again, as before. The kept
execution record (`retention.executionRecords`) of a tree ended at rest this way (also a #1694 deferred end) now holds the
run's values. Before, the record was kept a second time after the tree's keys were gone, and that header-only copy
overwrote the first. No API or store contract change, no migration.
