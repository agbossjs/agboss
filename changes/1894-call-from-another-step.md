---
section: Fixed
issue: 1894
---

**A step may call the application about another execution** (#1894). `app.unpause` and `app.resume`, called from a step
or an observer's hook for another thread, failed with `EmptyInputError`: the pass they started took over the LangGraph run of the calling step.
The other execution then ended as failed and its undos ran. Every call of the application now starts outside the calling
step, with none of its LangGraph run, step, lease or model call; a dry run stays a dry run. `app.unpause` is refused with
`PauseError.OwnExecution` also from an observer's hook of the execution and from a step of a separate execution the paused one called for, and no longer for work a
step left behind when it ended.
