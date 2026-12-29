---
section: Fixed
issue: 1609
---

**A thread in use is never swept because of a past turn written into it** (#1609). A thread's last activity, what `@Memory({ ttl })` counts from, was the time of the last write, even an older one: a shadow replay up to 0.1.3 that ran on a store listed in `providers`, or an instance whose clock was behind, moved it back, and the retention sweep could then remove a thread used an hour ago, with its summaries and audit rows. Now a write never moves the activity back, and a thread stays whatever its activity says while a turn that ran began inside the `ttl`, or a run of it paused, resumed or ended inside it, so threads already moved back are safe too. A store of your own must do the same: see `deleteIdleThreads` in `Your-own-store`; `executionRecordContract` checks it.
