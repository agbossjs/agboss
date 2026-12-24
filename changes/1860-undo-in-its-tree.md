---
section: Fixed
issue: 1860
---

**The undo of a queued child belongs to its execution tree** (#1860): The outbound call of a queued child's undo is now listed with its
execution, and is refused once the execution's data was erased. If you erased data with `abandonUndo`, run the erasure once more. The same
holds for the undo of a child that had finished before its parent failed. In such an undo `executionContext.root`, `parent` and `depth` now
say where the child stands in its tree; `root` named the child itself. A refund an older version began is not sent again.
