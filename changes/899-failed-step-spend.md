---
section: Fixed
issue: 899
---

A failed step's records hold all it spent (#899). When a file of a tool's result failed the step (over a limit, unreadable, its transcriber or redactor down), an output guardrail blocked the answer, or a project's own error ended the loop, the calls made before it were in the cost ledger but missing from the step's record, the child's record, `result.spend` and the turn's cost; parallel tool calls of the same move lost theirs too, and so did what a step's code reported (`SpendRecorder`) when no `.onError` took its failure. The kept history of a root execution that failed now has its last step, that step's tool calls and its spend. A failed branch that fails its launch is counted once in the turn's cost, not twice. A model's masking of a tool result whose file then failed the step is one ledger entry. What a failure carries belongs to one step of one execution, never to the error object: a constant error, or a rejected promise a service keeps, thrown in two executions — of two tenants — carries nothing from one to the other, in a record, a budget or the error's own `usage`. Budgets were right before: they read the ledger.
