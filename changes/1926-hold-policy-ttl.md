---
section: Fixed
issue: 1926
---

**The `ttl` of a hold policy cancels the execution** (#1926): the policy named itself as the owner of the thread, so its cancel was
always refused with `execution.thread-owner-mismatch` and the execution stayed held. It now acts as an audited operator, whoever owns the
thread; the history names `system:hold-policy`. An application that sets a `ttl` will now see executions held for longer
than that cancelled, with their undo, as documented.
