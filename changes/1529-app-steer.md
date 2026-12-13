---
section: Added
issue: 1529
---

**Audited mid-flight steering of an execution** (#1529): `app.steer(threadId, { actor, instruction, agent?,
unpause? })` and `agboss steer <threadId> "<instruction>" --actor <id> [--agent <name>] [--unpause]` record an
operator's directive on a paused (`app.pause`, `@ToolApproval`, `@ExternalTask`) or running execution, on any instance.
The next `@Agent` model call of the tree — or only the agent named — reads it once inside the run's trusted
`<system-reminder token="…">` (`Operator directive: …`); a model call that answered while a directive for its agent
waited is asked again (never past `maxModelCalls`). The directive is kept on the tree's fence row
(`agboss_tree_fences.pending_steer`: masked by the workflow's PII policies, AES-GCM sealed under `piiSecret`, no actor);
who steered goes to the thread's status history (`StatusTrigger.Steer`) and the execution history's `steers[]` under
the actor write guard, anonymised by `app.eraseData({ actorId })`. A directive no agent read is cleared at the tree's end
and recorded `missed-target-agent` — never delivered to another agent. Observers get `onExecutionSteered`
(`SteerOutcome`); refusals (no actor, another owner's thread, an ended, cancelled, held or erased tree, an erasure in
progress) write nothing. Store contracts: `ExecutionLeaseRepository.recordSteer` / `pendingSteerOf` / `claimSteer` /
`clearSteer` and `ExecutionHistoryRepository.recordSteer` (a store of your own implements them; the contract suites
cover them). SQLite files of 0.1.2 (schema 107) are migrated in place to 108. The agent loop's frame texts gained the
directive's, so every workflow's `configHash` changes once on upgrade.
