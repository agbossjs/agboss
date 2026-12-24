---
section: Fixed
issue: 333
---

**A child workflow that pauses twice takes each answer once, and a tree cut short between its levels goes on** (#333, #1571): a parent's step that waits a second time for the same child is given the child's earlier answer again first. It was recognised by LangGraph's interrupt id, which LangGraph 1.4 (the oldest version supported) gives to every interrupt of one step, so there a child that itself waited for a child ran once more for nothing, and a priced reply to a step's second pause was added to the budgets' ledger twice. An answer is now matched by the pause it names, at any depth, on every supported LangGraph version. With children on any instance, a child with
two branches that wait, both answered at the same moment on two instances, no longer leaves the run paused with no pause left to answer. And
a run three levels deep in one process whose instance stopped after an answer was taken is continued by the next instance, when the child
that was cut short waits at nothing else. If a branch beside it still waits, the branch that was cut short goes on once that one is answered.
