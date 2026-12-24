---
section: Added
issue: 1689
---

**The fence rows of ended trees are collected** (#1689): once a tree's lease row is gone past the horizon, the retention
sweep removes its `agboss_tree_fences` row when no store an erasure reaches holds data of it — every store answers the
new `holdsDataOf(tree)` probe, the built-in ones from their data map — and, for the last row of an owner's thread, of the
thread too, so `eraseData({ ownerId | threadId })` finds the same rows as before. Erased and held trees keep their rows,
execution ids are never removed, and a fenced write of a collected tree is refused. The sweep marks a tree before it asks
the stores, and a checkpoint, tree key, queued child, history row, stream append, pause or pause answer of a marked tree is refused
(`ExecutionError.Erased`), so nothing lands between the answer and the removal. A store without `holdsDataOf` stops
the GC for the whole application (`retention.fence-gc-blocked-by-store`, shown by `agboss doctor`): store packages need
the probe. A tree whose lease row the sweep removed is never taken again (its last token is kept on its id's row), and a fenced
write and `leaseStateOf` now compare the lease's holder beside its token; a cluster mirror, `claimExecutionId` and
`raiseFrameworkHold` write nothing for a collected tree. SQLite gains `agboss_tree_fences.lease_ended_at`,
`execution_ids.ended_token` / `fence_collected` and two indexes (one lets the lease sweep walk trees that are kept for good
without scanning the table), from the schema stamp `111` on: opening a 0.1.3 file
migrates it (`agboss db status` shows the step `tree-ends-fence-gc`, stop-required), and a 0.1.3 instance then refuses
the file (`StoreError.SchemaTooNew`) — stop the 0.1.3 instances before the first 0.1.4 one opens it. A lease
kept by a child's own execution id (a child on another instance that paused) is judged by its root: it goes only once the
root ended, never while the tree is held or erased, and it keeps the tree's fence row until then. A development file that
an unreleased build swept may lack the last token of a tree (it could be taken again at token 1) or bar a paused child for
good — recreate such a file; no released version swept these rows. The stores are asked about a page of trees at once
(`holdsDataOfEach`, for a store that reads all it keeps: the local-disk files), the sweep's budget is read between
candidates, and the retention no longer holds up the recovery of crashed executions. `eraseData` erases the pauses before
the records, and an answer that the retention moves between the two is refused once the tree is erased. A file saved for a
tree that was erased or collected meanwhile is removed again and its save throws `ExecutionError.Erased`. **For store
authors:** `ExecutionLeaseRepository` gains `treeGoneOf` and `keepsFenceRows` (a lease store without
`deleteCollectableFencesBefore` says why), `deleteEndedTreeMetadataBefore` an `isOver` argument, and `FileRepository`
`deleteFile`.
