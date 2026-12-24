---
section: Fixed
issue: 1341
---

**A tree paused while its child workflow or a parallel launch works goes on after `app.unpause`** (#1341).
A pause (`AfterStep` or `Immediate`) met by a child workflow on its parent's instance was kept as the
child's end: the unpaused tree ended `cancelled`, its open undos run. An `AfterStep` pause met by a branch of a parallel
launch was kept as the branch's failure: the unpaused tree failed with the pause. Now neither ends: nothing is
undone, recorded as failed or told to `onExecutionError`, and the unpaused tree goes on from the child's or
the branch's own checkpoint. After an `AfterStep` pause no step runs twice — a branch at work beside the paused one
ends its step and keeps its result; after an `Immediate` one only the interrupted steps run again. A cancel, a failure
and a launch's abort met beside the pause still win; a child's step that failed just before an `Immediate`
pause is not run again. Also fixed: the undo of a child taken up again on a later pass failed with
"has no compensateWith action to undo it" when the entry had been moved up from its own child.
