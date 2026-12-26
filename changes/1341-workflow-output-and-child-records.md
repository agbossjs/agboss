---
section: Added
issue: 1341
---

**`WorkflowExecutionOutput`, `isFinish`, and discriminated child records** (#1341):

- `ComponentRecord<TName extends string = string>` and `FinishedExecutionOutput<TOutput = unknown, TFinish extends string = string>` preserve the literal finish name after `agboss check`.
- `WorkflowFinishedExecutionOutput<TStart>` and `WorkflowExecutionOutput<TStart>` distribute `app.execute(Start, …)` finishes over `AGBossTypes.WorkflowStarts[NameOf<TStart>]["finishes"]` and `AGBossTypes.Outputs[TFinish]`, while keeping `Finished` with `MissingGeneratedTypes` before codegen.
- `isFinish(result, FinishClass)` narrows both `result.status === ExecutionStatus.Finished` and `result.output` / `result.finish` to that finish class.
- `EndedChildRecord` and `ChildExecutionRecord` are discriminated unions on `ChildExecutionStatus`: `Finished` guarantees `finish` and `output`, `Failed` guarantees `error`, and `Stopped` / `Cancelled` carry optional `reason` and `error`. `StoredEndedChild` and stored history parsing validate the same discriminated union.
