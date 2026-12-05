---
section: Breaking
issue: 1471
---

**`ApprovalRecord.by` names no person** (#1471, #1453 decisions 85 and 118): for a delegate pause the decision's `by` is the fixed label `"an approver"` (the thread's owner for an owner's pause, the channel's name for a decision a channel made at once), never `actor.id`. The actor's id lives only in the pause's own records (`PauseRecord.answer.actor`, the trail, the answer log and the history's `pauses[]`), where an anonymisation reaches it; it no longer enters `AgentLoopState.approvals` or `messages`, the checkpoints or the model's prompt (`approved by an approver and DONE`). For the Upgrade Guide: read the answerer from the pause's records, not from `ApprovalRecord.by`.
