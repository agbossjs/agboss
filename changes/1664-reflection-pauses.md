---
section: Added
issue: 1664
---

**The rollups count pauses and tool approvals** (#1664): an ended run adds, per node, `pauseOpened`, `pauseExpiredOrAbandoned` (the deadline
passed, or the run ended while the pause waited) and `toolApprovalsDeclinedOrEdited`, so the `abandoned-pause-hotspot` can fire. A child
workflow's pauses count at the node that launched it. A declined or edited approval leaves a sample of the kind `tool-approval-intervention`,
an unanswered pause one of `incident-or-abandoned-pause`. The bucket's `pausesOpened`
and `pausesClosed` add up the pauses of the runs that ended in it.
