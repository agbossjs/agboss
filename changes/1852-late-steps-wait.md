---
section: Fixed
issue: 1852
---

**Late step results are stored before a pass pauses, holds, cancels, stops, fails, or closes** (#1852): when a pass stops while another step of the same tree is still running, the pass blocks new steps, keeps its lease renewed, waits for the running step to return, and saves the step's full checkpoint write before raising a hold, running undo, parking, or recording the outcome. If the instance shuts down before the step returns, the lease is left to expire so the next holder places the execution on hold instead of racing the step. `app.execute` and hold notices therefore wait for running sibling steps to return; questions to a person still go out immediately. After `compensationTimeout`, a `compensation.step-still-running` warning names the running step. On LangGraph 1.4.17, a nested agent loop no longer reruns parallel tools that already finished before a crash. No migration.
