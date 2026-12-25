---
section: Fixed
issue: 1868
---

**A refund is sent once when the execution is cancelled while another instance undoes its child** (#1868): The instance of a queued child
could begin an undo, stop, and leave the rest to the root's instance, which looked for the refund's record under its own lease, found
none and sent it again. `Idempotency.sendOnce` and `runOnce` now find a step's record by its step, whichever instance wrote it. A refund
sent without an answer is asked for or held, and one that another instance is still sending is waited for. Stores outside the core look a
step's record up by tenant, step key and name; `storeConformance` checks it. Only builds of `main` from before this change still look under
their own lease; an upgrade from 0.1.3 (stop, migrate, start) runs none beside a new one.
