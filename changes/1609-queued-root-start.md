---
section: Fixed
issue: 1609
---

**An accepted root is not lost before its first step** (#1609, review 0.1.4): a store call given up on (`StoreError.CallTimeout`, `StoreError.OutcomeUnknown`) before a queued root began ended it `failed` with no step run; its row now goes back to the queue and it runs once, also when the call had taken effect. A worker that died between moving the record to `running` and the first checkpoint left a root the recovery failed (`execution.nothing-to-recover`); it is now put back in the queue. On an `Ingress` instance an A2A accept that stopped between keeping the task's id and saving the root's row left a task no resend could start: the resend now queues it, once. A task whose root waited in the queue with no record written yet was cancelled by the first `GetTask` after the start timeout; it now waits. A task answered as canceled or failed has its tree marked cancelled first, so a root queued late under its id ends before its first step.
