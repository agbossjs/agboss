---
section: Fixed
issue: 1895
---

**A queued execution whose payload ends its worker is not claimed without end** (#1895): the worker opened the payload before it took the lease
of the execution, so a process that died in a codec or in the validation of the input left nothing to count, and ended one worker after
another. The lease is now taken first: such a death is a takeover as any other, and at `recovery.maxTakeovers` the execution is held with
`HoldReason.TakeoverLimit`, its payload closed until `app.liftHold`. A cancel recorded meanwhile ends it without opening the payload once more.
