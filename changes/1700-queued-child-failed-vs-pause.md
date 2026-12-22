---
section: Fixed
issue: 1700
---

**A child on another instance whose step already failed is no longer parked by an `Immediate` pause of its tree**
(#1700): a `ChildPlacement.AnyWorker` child's step failed, and the tree's pause, found by its worker's look while the
failure was being written, aborted the child's run. LangChain's stream reported the pause in place of the failure, so the
worker parked the child, its row left `Running`, and the unpaused parent's wait had a worker run the failed step again
(a charging step charged twice). The worker now ends the child with the failure its run had before the pause: its row is
`Failed` with the step's own error, the parent fails its step with it, and the step never runs again. A step that fails
only after its run was aborted by the pause was interrupted, not failed: the child parks and the unpaused parent's wait
runs it again, as before. A cancel found with the pause still outranks the failure. No API or store contract change, no
migration.
