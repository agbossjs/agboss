---
section: Fixed
issue: 333
---

**A child workflow that pauses twice takes each answer once, and a tree cut short between its levels goes on** (#333, #1571): a parent's
step that waits a second time for the same child is given the child's earlier answer again first. It was recognised by LangGraph's interrupt
id, which LangGraph 1.4 (the oldest version supported) gives to every interrupt of one step, so there a child that itself waited for a child
ran once more for nothing, and a priced reply to a step's second pause was added to the budgets' ledger twice. An answer is now matched by
the pause it names, at any depth, on every supported LangGraph version. With children on any instance, a child with two branches that wait,
both answered at the same moment on two instances, no longer leaves the run paused with no pause left to answer. And a run three levels deep
in one process whose instance stopped after an answer was taken is continued by the next instance, also when another branch beside the one
that was cut short still waits for its own answer. One limit is left: after `app.pause` and `app.unpause`, such a cut-short branch goes on
only when the other branch is answered. An answer to a pause that was given to another person (`app.reassignPause`) is recognised by any id
the pause has had, so a child already queued when a deployment is updated takes it too. And an answer that no step took is never marked
taken: it stays recorded, with the warning `pause.answer-not-taken` in the log. If the pass moved none of the answers it had, the execution
is **held** with the new reason `HoldReason.AnswerNotTaken` (`answer-not-taken`): the same pass would tell the observers and write its rows
again at every look. No step, tool or model call ran twice in it. `agboss holds list` shows it, and a lift tries the answer once more.
