---
section: Fixed
issue: 1609
---

**A store read that fails right after a lease was taken gives the lease back** (#1609): a resume, a recovery or an expiry reads the undo mark, the pause mark and the root's record under the lease it just took; when one of these reads failed, nobody released the lease and the process renewed it for as long as it lived — the root stayed `running`, every other instance found the tree busy, and `app.cancel` answered `true` with no effect. The lease is now released on any failure between the take and the pass, and the caller gets the first error also when the release itself fails (the renewals have stopped, the lease expires); the recorded answer is taken by the next take, exactly once. So an `app.resume` that rejects with a store's error has not refused the approval: it can already be recorded and will be carried out, and the approver must not act on it another way. The reclaim of a queued child had the same gap.
