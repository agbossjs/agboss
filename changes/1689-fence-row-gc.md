---
section: Added
issue: 1689
---

**The fence rows of ended trees are collected** (#1689): once a tree's lease row is gone past the horizon, the retention
sweep removes its `agboss_tree_fences` row when no store an erasure reaches holds data of it — every store answers the
new `holdsDataOf(tree)` probe, the built-in ones from their data map — and, for the last row of an owner's thread, of the
thread too, so `eraseData({ ownerId | threadId })` finds the same rows as before. Erased and held trees keep their rows,
execution ids are never removed, and a fenced write of a collected tree is refused. A store without `holdsDataOf` stops
the GC for the whole application (`retention.fence-gc-blocked-by-store`, shown by `agboss doctor`): store packages need
the probe. A tree whose lease row the sweep removed is never taken again (its last token is kept on its id's row), and a fenced
write now compares the lease's holder beside its token. SQLite gains `agboss_tree_fences.lease_ended_at`,
`execution_ids.ended_token` / `fence_collected` and an index (online-safe additions, no stamp change).
