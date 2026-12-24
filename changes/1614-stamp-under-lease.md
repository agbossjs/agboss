---
section: Fixed
issue: 1614
---

**A build writes itself on an execution only once it holds its lease** (#1614, #1465): a recovery and a pause's expiry decided whether
this build may continue the execution, recorded the build on it, and only then tried for its lease. In a rolling deployment the build that
lost the lease was then recorded as the last one, and at the next pause, whose checkpoint the other build wrote, it was no longer asked
whether it may continue. Now the decision is made before the lease without recording it, and made again and recorded under the lease; a
refusal gives the lease back.
