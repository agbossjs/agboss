# Pause seam

A run ends at a workflow finish and the next question is a new run in the same thread — unless a
tool needs a decision first. Then the call **pauses**: `app.execute` returns `status:
ExecutionStatus.Paused` with every waiting call in `pending`, and `app.resume({ pauseId, decision })`
answers one of them ([Pauses](Pauses): several pauses at once, who answers, concurrent answers). This
page is how a pause works inside: the core defines where and how, so a pause never contradicts
limits, spend recording or Turns.

## Plug it in

A tool that needs approval names a **channel** — who is asked — found through the tool, nothing to
list in the workflow (#267): a concrete `@Channel` used as is (`AutoApproveChannel` / `AutoRejectChannel` decide at once, for tests and scripts; an owner's approval
needs none) or a
**channel role** whose implementation the application lists
([Tools → Approval channels](Tools#approval-channels)):

<!-- snippet-context
import { inline, Agent, ExecutionStatus, PauseRespondent, Tool, ToolApproval, Workflow, WorkflowFinish, WorkflowStart, onStart, Ttl } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { Email, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { days } from "@agboss/core/units";
class EmailDraft { @Email() to!: string; @Text() body!: string; }
class EmailSent { @Text() id!: string; }
@WorkflowStart({ name: "task-workflow-start", description: "A task", input: WorkflowStartTextDto })
export class TaskStart {}
@WorkflowFinish({ name: "done-workflow-finish", description: "Done", output: WorkflowFinishTextDto })
export class Done {}
-->

```ts file=errands.workflow.ts
@ToolApproval({
  name: "owner-tool-approval",
  description: "The thread's owner approves the call",
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
export class OwnerApproval {}

@Tool({
  name: "send-email-tool",
  description: "Sends an email",
  effect: "at-least-once", reason: "a repeated email is a duplicate the recipient can ignore",
  input: EmailDraft,
  output: EmailSent,
  approval: OwnerApproval, // the call waits for the owner's decision
})
export class SendEmail {
  execute(draft: EmailDraft): Promise<EmailSent> {
    return Promise.resolve({ id: `sent to ${draft.to}` });
  }
}

@Agent({ name: "assistant-agent", description: "Does errands", prompt: inline("Do the errand."), model: "moonshotai/kimi-k2.6", tools: [SendEmail] })
export class Assistant {}

@Workflow({
  name: "errands-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(TaskStart)
      .toAgent(Assistant)
      .toFinish(Done),
  ],
})
export class Errands {}
```

<!-- snippet-context
import { Application, ExecutionStatus, createApp } from "@agboss/core";
import { Errands, TaskStart } from "./errands.workflow.js";
-->

```ts
@Application({ name: "errands-application", version: "1.0.0", workflows: [Errands] })
class ErrandsApplication {}

const app = await createApp(ErrandsApplication);
const tenant = { tenantId: "acme", ownerId: "boss-1" };
const first = await app.execute(TaskStart, { text: "Email the report to my boss" }, tenant);
const [waiting] = first.pending; // { pauseId, respondent, target, step, channel?, input, toolCall, … }
if (first.status === ExecutionStatus.Paused && waiting?.pauseId !== undefined) {
  // the owner's pauses are answered by the thread's owner: their id is listed
  const done = await app.resume({ pauseId: waiting.pauseId, decision: { approved: true } }, tenant);
  console.log(done.output);
}
```

The decision is a `ToolCallApprovalDecisionDto` (`@agboss/core/dto`): `approved`, `reason?` — why,
`overrideInput?` — only with `approved: true`, checked by the tool's input. Who answered is not
part of it: the framework knows it from the resume (`actor`, or the thread's owner). It is
validated before it is recorded (`ValidationError.DtoInvalid` otherwise; the pause keeps waiting). `agboss
chat` asks in the terminal; a decline carries `reason: "declined in the terminal"`. `sensitive`
fields of the input DTO are shown masked.

A tool no longer pauses **to ask a question** itself: `ctx.pause(question)` went with `ctx` (#280).
Workflow questions — a `WorkflowPauseQuestionDto` asked of a person, the answer resuming the
execution — are not built yet: a question role (`ask` / `answer`) cannot be declared (#647), and
asking one from a step or a tool is #659.

Paused runs and their pauses live in the application's `PausedExecutionRepository` and their state
in its `BaseCheckpointSaver` (#261) — in memory by default, lost on restart. A pause survives a
restart when both are durable: a durable `@DatabaseStorage` in `@Application({ storage })` (#1321: its driver creates the
`PausedExecutionRepository` and the checkpointer, `SqliteDriver` on one machine).

## How it works

```mermaid
flowchart LR
  B[move boundary] --> R[pause record by step key]
  R -- new or not sent --> S[channel.send once] --> I[interrupt pauseId]
  R -- sent --> I
  R -- resolved --> T[tool runs once]
  I -- resume: the record is resolved --> R
  T --> C[collect] --> M[model: next turn]
```

1. Inside the agent's loop ([Agents](Agents)) a call whose tool needs approval is **not executed**:
   after the move boundary the loop's `approval` node runs the **pause step** (#267
   S35) in the call's frame. It records the pause by the step's idempotency key
   (`step.idempotencyKey`, the call's id in it) in its tree — `findOrCreateByStepKey`, by tenant,
   `rootExecutionId` and step key (#663: a step key names no tree, so another tree's pause is never
   found): a new record gets a random 128-bit `pauseId`, `Pending`, not sent.
2. **Send once**: a record not yet sent asks the channel — `send({ pauseId, value })`, `value` the
   call (`ToolCallApprovalAskDto`, `sensitive` fields masked). `ChannelOutcome.decided(decision)`
   closes the record at once (`Taken`, `PauseResolution.Decided`, kept for the audit trail and its
   retention) and the step goes on with that decision, validated like a reply.
   `ChannelOutcome.awaitReply()` marks the record sent — only while it is still `Pending`, so a
   reply that resolved it while `send` was returning is never overwritten and is taken at once —
   and the step stops at LangGraph's `interrupt({ pauseId })`: the run is **paused**, not finished.
   The loop is a compiled subgraph inside the agent's flow node, so everything before the pause is
   checkpointed and never repeated; the spend so far is read from the loop's checkpoint and
   written to the ledger at the pause — of every loop still waiting at an open pause, summed (each
   branch's own spend once; a branch that took its decision in this pass is the flow's now). A crash between the record and `send` asks again on the
   next try, with the same `pauseId`.
3. **A re-entry asks nothing**: a resume of a sibling pause runs every interrupted step again; a
   step whose record is sent and still `Pending` goes straight back to `interrupt()` (no second
   `send`, no `onExecutionPause` of its own); one `Resolved` takes its decision; one `Cancelled`
   (withdrawn) stops its branch, which ends `Cancelled`.
4. **The resume**: one `Command({ resume })` for the whole tree maps LangGraph's interrupt id of
   every pause with an answer (resolved or withdrawn); the pauses without one stop at their
   `interrupt()` again. A pass that took a decision marks its pause `Taken`. A resumed call: approved
   → the tool runs **once**; rejected → the model reads `Tool error: the call was rejected by <who
   answered>[: <reason>]`. The model is **not** asked again for the turn that asked for the call — it
   continues with the results.
5. **One call per pause**: two calls needing approval in one model turn → two pauses, in call order.
6. **A deadline** (#941): the record carries `expiresAt` (the smaller of the target's `timeout` and the
   run's deadline), `expiryBound` and `boundAt`, fixed when it is made, with `firstAskedAt`, `maxExpiresAt` and `escalationLimits`
   (the target's limits, read once and only narrowed by a move to another target: #1307). A re-entry of an expired pause
   (`Cancelled` / `Expired`) throws the internal expiry signal and the loop's approval node fails the whole
   agent step with `StepError.PauseExpired` (its spend kept) — or `LimitError.Deadline` when the run's deadline
   bound it; one the channel decided on expiry (`Resolved` / `DecidedOnExpiry`) gives that decision like any
   answer. See [Pauses → A deadline for the answer](Pauses#a-deadline-for-the-answer-941).

## Rules that keep the core consistent

| #   | Rule                                                                                      |
| --- | -------------------------------------------------------------------------------------------- |
| 1   | Spend before the pause is already in the ledger; on resume nothing is recorded twice      |
| 2   | The run budget left at the pause is checkpointed and carried over                         |
| 3   | The Turn is written with status `paused` and completed (same id) on resume                |
| 4   | Guardrails, limits, agent limits, history apply to the paused-and-resumed run as one run  |
| 5   | A rejection reaches the model as a tool error                                             |

After the decision and the agent's answer the router sends the turn to its workflow finish without a
model call (#100). Answering a pause that is closed (twice, after it was withdrawn) →
`PauseError.Closed` with its `reason` (`answered`, `withdrawn`, …). A failure after resume completes
the same Turn as `failed`. Decision recorded in [ADR-0004](ADR-0004-Pause-seam).

## After the decision

The loop goes on after the decision: the model reads the call's result (or the rejection) and
answers. **Then the turn ends** — the router is not asked again
(`stop: the agent answered after the approval decision`); a follow-up goes to the next turn (#100).

## Its notices (#940)

`PauseSeam.notices` (`recipientsOf(pause)`, `delivered()`) replaced the old `withdrawn` hook: every
transition call site — the pause step's `markSent`, `app.resume`, a cancel, a sibling branch's failure or a quorum
withdrawal, a tree's end — asks `recipientsOf` who hears of the change (the channel that asked when
it overrides `onPauseClosed` or `onPauseAnswerNotTaken`, and every `@ChannelListener`), passes it to
the store transition — the notices are written in its transaction — and calls `delivered()` right
after the transition returned, before anything that may throw. See
[Pauses → Telling the channel and the listeners](Pauses#telling-the-channel-and-the-listeners-940)
and [Several instances → Pause notices](Several-instances#pause-notices-and-the-pause-timers-940).
