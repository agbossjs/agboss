---
section: Fixed
issue: 1857
---

**A step that calls `app.unpause` for its own execution is refused instead of ending it** (#1857).
After an `Immediate` pause the call started a second pass that took over the LangGraph run of the calling step, found no
checkpoint there and failed with `EmptyInputError`; after an
`AfterStep` pause it waited for the step that made it, until that step's timeout. Both ended the execution as failed and
ran its undos. The call now throws the new `PauseError.OwnExecution` (`PauseErrorKind.OwnExecution`,
`pause.own-execution`) and changes nothing, also from a step of a child execution, and for `app.steer` with
`unpause: true` before the directive is recorded. As with any error, a step that does not catch it fails. Lift the pause
from outside the execution. `app.pause`, `app.stop` and `app.cancel` work from a step of the same execution as before,
now held by tests.
