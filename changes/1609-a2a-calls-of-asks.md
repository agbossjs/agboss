---
section: Fixed
issue: 1609
---

**A call to an `@A2AAgent` that a channel makes while it asks is a call of the step** (#1609): made by the `send` of an approval's
channel, or of an external task an agent asks, it told the peer no budget and left no `A2ACallRecord`; and the record of a call an
external task's channel made was lost when the execution paused, or when the task was a branch of a parallel launch. Such a call now
claims the budget the execution has left, and its record is in `a2aCalls`, never twice: decided at once, after a pause and its resume,
or when the ask fails. While the execution waits, the record is in the checkpoint with the pause's interrupt; it is masked wherever a
record is shown. A process that dies between the call and the write of its step or pause can still leave no record. Steps of a parallel
launch keep the A2A calls of their code too.
