---
section: Fixed
issue: 1609
---

**A late `app.resume` of a tree that was paused from outside and then cancelled or stopped is refused as closed** (#1609): the answer was recorded, but another instance's sweep moved the tree before the resume had its lease, and an operator froze (`app.pause`) and ended it meanwhile. The pause mark outlives the tree's end on the fence row, and the resume looked at it before the ended record, so it rejected with `NotPausedError`. It now rejects with `PauseError.Closed` and the reason the pause closed with, as for every other ended tree, and first finishes the removal of the tree's keys.
