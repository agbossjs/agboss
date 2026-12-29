# Held executions — the hold policy

Since 0.1.2 the framework **holds** an execution tree it cannot continue safely instead of failing it
([ADR-0040](ADR-0040-A-tree-that-cannot-be-continued-is-held-not-failed)): no step runs, nothing is undone, the
checkpoint stays as it was, and the tree waits for `app.liftHold` / `app.cancelHeld` (`agboss holds lift|cancel`).
Since 0.1.3 (#1552) the framework also **acts on its own** about a held tree, by a per-reason **hold policy**: it lifts
a tree onto a build proven to continue it, tells somebody through a channel, and — only when you opt in — cancels it
with its undo after a time. The defaults never lose money: they never cancel.

A hold in one branch of a parallel launch holds the whole tree, also under a quorum that is decided already: when a branch
that is no longer needed meets a hold, the next step waits. After the lift the branches that answered are not run again.

When a pass ends while another step of the same tree is still running (for a hold, pause, cancel, stop, failure, or shutdown),
the pass stops starting new steps, keeps its lease renewed, waits for the running step to return, and stores that step's whole
checkpoint write before raising the hold or resolving `app.execute` (#1852). Consequently, a hold notice and `app.execute` wait
for running siblings to return; questions to a person are still sent as soon as the asking step opens its pause. Once
`compensationTimeout` elapses while still waiting, `compensation.step-still-running` warns with the running step's name and
why the wait continues. If a step never returns, the wait ends on the step's own timeout (when configured), on lease loss (no
late write is stored and the next holder decides), on `app.close()`'s `shutdownTimeout` (the lease is not released and expires
so the next holder holds the tree as `effect-outcome-unknown`), or on a process crash (same expiry).

## The eleven reasons and their runbooks

| Reason | Why it is held | What to do | The command |
| --- | --- | --- | --- |
| `no-compatible-build` | No build alive can continue it (#1465, [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)) | Deploy a build that can, or roll back (`agboss snapshots activate --build <buildId> --dry-run`). A compatible build lifts it on its own. | `agboss holds lift --reason no-compatible-build --dry-run` |
| `restored-value-invalid` | A value restored from the checkpoint no longer fits its DTO | Deploy a build whose DTO reads the stored value again (a backward-compatible DTO, a migration). A compatible build lifts it on its own. | `agboss holds lift --reason restored-value-invalid --dry-run` |
| `checkpoint-unreadable` | No key opens its checkpoint (#1401) | Restore the PII secret that sealed it (`piiSecret` / `previousPiiSecret`), then lift. When the log's `execution.held` names an outbound call that was stored unsealed, no secret helps: look up in the other system what the call did, then `app.stop` ([Upgrading to 0.1.4](Upgrading-to-0.1.4#finish-the-calls-that-left-the-system)). Never cancelled on a timer: its undo cannot be read. | `agboss holds lift --reason checkpoint-unreadable --dry-run` |
| `required-input-missing` | A node's required input has no value | Deploy the fix of the graph that produces it, then lift. | `agboss holds lift --reason required-input-missing --dry-run` |
| `model-snapshot-mismatch` | A provider served another model snapshot than the attested build sealed, or a fallback answered that is not in the sealed chain (#1461) | Re-attest the build so that it seals the served snapshot (`agboss build`), or roll the provider back. An attested build of another manifest, or an explicit override, lifts it on its own. | `agboss holds lift --reason model-snapshot-mismatch --dry-run` |
| `answer-not-taken` | A recorded answer reached none of the steps that wait, and the pass moved nothing else (#333): the same pass would only repeat | Look at the pauses it waits at (`app.listPauses`); the log's warning `pause.answer-not-taken` names the one whose answer reached no step. Deploy the fix, then lift: the recorded answer is given once more, and the execution is held again if it still reaches no step. No answer is accepted while it is held (`execution.held`), and the recorded one is not replaced by another. If it cannot be repaired, cancel it with its undo (`agboss holds cancel --reason answer-not-taken --dry-run`). | `agboss holds lift --reason answer-not-taken --dry-run` |
| `effect-outcome-unknown`  | Something of it may or may not have taken effect: a call through `Idempotency.sendOnce` or to an A2A agent whose outcome nobody can tell (#1843), or an undoable action whose instance was lost (#1850) | A call (it has a `callId`): ask the other system, then settle it (`agboss executions settle-outbound <id>`); the hold ends by itself once none is left. An action: look where its effect would be (the payment provider, say), undo by hand what is there, then lift: a step held before its failure was taken runs once more. | `agboss holds lift --reason effect-outcome-unknown --dry-run`  |
| `takeover-limit` | Its process died, or hung past its lease, `recovery.maxTakeovers` times (default 3) with nothing finished in between (#1878, [Recovery](Several-instances#recovery)) | Find why the process died (out of memory, a blocked event loop), or whether the work inside `Idempotency.runOnce` takes longer than the store's command timeout (`store.call-timeout` in the log), and **whether its last step took effect**: nobody saw that step end. `detail` (`app.listHeld`, `agboss holds list`) names the step, the undo or the read it died in, and how often. Several trees held at about the same time may have one culprit; the others only need the lift. Deploy the fix, then lift: it gets its attempts anew, and an undo goes on with what it still owes. | `agboss holds lift --reason takeover-limit --dry-run` |
| `takeover-ceiling` | Its process died, or hung past its lease, ten times `recovery.maxTakeovers` (default 30) with nothing finished in between, and too few of them counted for `takeover-limit`: the others fell into outages of a store (#1878) | Find why the stores could not be reached, and whether the step brings them down itself. The log's `execution.takeover-spared` says how many takeovers an outage explained. Then lift: it gets its attempts anew. | `agboss holds lift --reason takeover-ceiling --dry-run` |
| `unrecognised` | A newer build held it for a reason this build does not know (#1851) | `agboss holds list` shows the word the newer build recorded (`recordedReason` in `app.listHeld`). Act on it with that build's `agboss`, or lift it once you know that its cause is gone: this build cannot check that, and the execution goes on from its checkpoint as after any lift, at your word. This build never lifts or cancels it on its own. While such a hold is due and no newer build has planned it, a pool of older builds does not scale to zero: lift or cancel the execution, or run the newer build. | `agboss holds lift --reason unrecognised --dry-run` |
| `variant-unavailable` | An experiment pinned it to a build or a profile that no live instance can run any more (each said so; a busy one is waited for) (#1665, [ADR-0048](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries)); the log names it | Start an instance of that build, or one that can run that profile (its provider's key): it lifts the execution on its own. Else cancel it: it is never moved onto control. | `agboss holds lift --reason variant-unavailable --dry-run` |

**A call of unknown outcome** (#1843) holds its execution where the step stood. No side path, retry or undo runs, for each could
do again what may be done; [which calls hold, and how a workflow decides itself](Several-instances#calls-that-leave-the-system-505).
A settled call is not sent again: the step runs once more and reads its result, or fails with
`OutboundCallError.NotExecuted`, which any `.onError` takes. A lift by hand before that settles nothing: the step asks the
call's `recovery` again, and the execution is held again when that cannot tell either. `onLift` of `app.listHeld` says what the
execution does after the hold: it `"continues"`, or it `"ends"`, since it was cancelled.

**The framework asks again by itself** (#1843), so that an answer the other system has later ends the hold without anybody. It
does so when every call the execution is held for was made by an action and has a `recovery` that looks the call up
(`permanentLookup`, `lookupWithin`): it lifts the hold, and **the step runs again, so the action's own code before the call runs
again too**. The lookup then decides: `completed` lets the step go on, `notExecuted` lets `sendOnce` send, as after a crash,
`unknown` holds the execution as before. It asks three times at most over the whole hold, 1 minute, 10 minutes and 1 hour after
each hold began, never before the call's `timeout` is over and never while its sender may be alive. The count is stored
(`unknownEffects[].timesAsked`; in the log: `hold.calls-asked-again`), and nobody is told of the hold a second time because of it.
After the third time it waits for a person. It never asks for a call with `replayWithin` (a second run learns nothing), an
agent's tool call, a call to an A2A agent, an undo's call, or while a cancel, a stop or a pause is asked for.
The waits and lease checks assume synced clocks across instances: an instance whose clock runs ahead can measure a wait
as elapsed early, and on stores whose `leaseStateOf` checks expiry against the polling instance's clock (in-memory and
SQLite) it can close a live sender's lease early and lift the hold.

**Declared price reservation and repeat guard** (#1843):
- A call that declares `costPerCall` (`Idempotency.sendOnce` or `@A2AAgent`) stores that price on its pending intent,
  reserves it against the execution's budgets across restarts, takeovers, pauses, holds, cancels, and child executions
  (against the root's budget) — and across every tenant for `BudgetScope.Application` dollar budgets via
  `findAllPendingByCounters` — books it once, under the ledger id its record keeps, when executed or settled as `"executed"`,
  and releases the reservation when not executed. The branches of `inParallel` and `forEachItem` reserve as a step of
  the path does. A call sent again after a failure is checked and reserved again, at the price it declares now.
- A call that ended before the entries the ledger keeps (`retention.costLedgerEntries`) is not booked again: the log
  says `cost-ledger.booking-expired` once per look, and its execution goes on. If the instance died before the first
  booking, the budgets do not show that price.
- An undo's call, and one made by the reaction to a limit, is reserved and booked the same way, but never refused for the
  budget: the money has to go back.
- In an agent loop, once a tool leaves an unsettled unknown outbound call or runs with its answer withheld, repeating
  the same tool with canonical-equal arguments is refused deterministically (`tool.repeat-unknown-outcome` /
  `tool.repeat-withheld`). Different arguments still pass, and an outbound call settled as not executed may be called
  again.

**Cancelled over a call of unknown outcome** (#1843): what happens depends on whether the step that made the call has an undo.

| The step                                        | `app.cancel`                                                                                                                                                                                                                                              | Once the call is settled                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| has one (`compensateWith`)                      | is taken and answers `isUndoPending: true`. Everything whose outcome is known is undone, and the execution stays held with `onLift: "ends"`                                                                                                              | executed: the call is undone once; not executed: there is nothing to undo. The execution ends `cancelled` |
| has none (an agent's tool call is always one) | ends the execution `cancelled` after its other undoes. The call is left as it is: a warning `execution.cancelled-with-unknown-calls` names it, the audit log gets an `OutboundCallLeft` row, and `app.pendingOutboundCallsOf` still lists it | it is kept with the call; nobody acts on it                                                              |

`app.stop` ends a held execution without any undo.

The undo of a call that was carried out reads what its step returned, and the cancel cut that step off before it returned.
So **the action's own code runs once more**, only for its undo, with the same idempotency key:

- only an action with `effect: "idempotent"` and `compensateWith`, and only after a cancel;
- its calls give their stored results. Anything new is refused with `ExecutionError.CancelFenced`: a `sendOnce`, a `runOnce`, a
  fenced write, a model or decision call, an MCP or A2A call, a call of the application. `executionContext.signal` is aborted
  from the start, and `executionContext.step.isForUndo` is `true`;
- its `timeout` or `executionLimits.compensationTimeout` bounds it, whichever is shorter. Nothing after the step runs;
- observers, the history and the audit log show it as a step with `isForUndo`.

When that gives no answer, the execution stays held for a person, and `unknownEffects` says `needsUndoByHand: true` for the call
(in the log: `compensation.undo-not-learned`). This is so when the action is not `idempotent`, when it fails, runs out of time
or asks for something new, and when the call was settled as executed without its `result`: give the result when you settle a
call that has an undo. Undo it by hand and end the execution with `app.stop`. A lift tries the step once more; nothing
else does.

For actions, `effect-outcome-unknown` names the actions and their executions (`unknownEffects` of `app.listHeld`, `agboss holds list`),
never an input. An action that had not begun yet when its instance was lost is named as well, since nobody can tell. Only a
success settles it: another instance runs the action again, and if that run fails or is stopped, the first one may still
have taken effect. A step whose undo action was not run, because it would reach another execution's work or nobody can say
that it would not (#1621), is held the same way: `mixed` of its entry names its own effects, those of others, and who relies on them,
executions or steps of its own
([Rollback](Rollback#one-effect-is-undone-once-and-never-while-another-execution-relies-on-it-1621)). The execution is held then even when the parent has an `.onError` for the child. When it could not be
read which actions were under way, the child's workflow is named instead; that may be a false alarm.

It is held earlier when the second run fails, in the execution's own process or in a child on another worker: before an
`.onError` is taken, the child's own or the parent's, and before anything ends `failed`. After a lift the step runs once more, with the same idempotency key, and a failure then goes its
usual way; when its instance is lost once more, the execution is held again. Before the lift make sure that its first effect is undone, or that a repeat is safe. There is no hold when the
records show that the first run did nothing: it had recorded a call of `Idempotency.sendOnce` before its instance was lost, and
every such call of the step was definitely refused. A call that only the second run recorded says nothing of the first. An action that
also does something outside `sendOnce` before its call cannot be seen: send every effect of such an action through it.

The same holds for a child whose own flow went on without the action, because its join needed fewer branches. The child ends well, and the execution is held at its end. The way the flow took instead may have done the same once
more, so look for two effects. `step` names the step and its visit (`pay-action:1`), where it is known.

The same reason holds an execution whose undoable action has effects of its own beside those another execution made (#1621,
[Rollback](Rollback#an-effect-another-execution-made-is-not-undone-1621)): its undo action would undo both, so it did not run.
There the outcome is known. The entry of `unknownEffects` has `mixed`: `own` names the effects to undo by hand, `others`
the ones to leave alone, with the execution that made each (none when the store does not say).

`agboss holds list` groups the held executions by `(reason, heldByBuildId)` with the count, the oldest age and the
recommended action and command of each group (`--json`: `items` as in 0.1.2, plus `groups`); `--reason` takes all eleven
reasons on `list`, `lift` and `cancel`.

## The policy

`@Application({ holdPolicy })` and `@Workflow({ holdPolicy })` set it per reason; a workflow's field wins over its
application's, the application's over the defaults (field by field, as `defaults` do). The policy of a held tree is the
one of its root workflow.

| Reason                    | Default                                                      |
| ------------------------- | ------------------------------------------------------------ |
| `restored-value-invalid`  | auto-lift, escalation                                        |
| `no-compatible-build`     | auto-lift, escalation                                        |
| `model-snapshot-mismatch` | auto-lift (an attested or overridden build only), escalation |
| `variant-unavailable`     | auto-lift (an instance of its build, or with its profile, only), escalation |
| `checkpoint-unreadable`   | escalation; `ttl` refused                                    |
| `required-input-missing`  | escalation; a person is asked first only with `ask`          |
| `answer-not-taken`        | escalation                                                   |
| `effect-outcome-unknown`  | escalation; `autoLift` and `ttl` refused                     |
| `takeover-limit`          | escalation                                                   |
| `takeover-ceiling`        | escalation                                                   |
| `unrecognised` | escalation; `autoLift` and `ttl` refused |

```ts
import { HoldReason, type HoldPolicy } from "@agboss/core";
import { days, hours, minutes } from "@agboss/core/units";

// @Application({ …, channels: [OpsPagerChannel], holdPolicy })
export const holdPolicy: HoldPolicy = {
  // every reason's escalation unless it sets its own: the channel, who, and when to tell again
  escalation: { assignees: ["payments-oncall"], escalateAfter: hours(2) },
  [HoldReason.NoCompatibleBuild]: {
    autoLift: { enabled: true, minHoldAge: minutes(5), maxAttempts: 3 },
    // opt-in: cancel with its undo once held a week (refused for a workflow whose effects a cancel does not undo)
    ttl: days(7),
  },
  [HoldReason.RequiredInputMissing]: { escalation: { escalateTo: { assignees: ["desk-leads"] } } },
  [HoldReason.CheckpointUnreadable]: { escalation: true },
};
```

- **`autoLift`** — `true`, `false` or `{ enabled, minHoldAge, maxAttempts }` (default `maxAttempts: 3`). A lift is
  tried only when every check passes, each failing closed: the tree has been held `minHoldAge` and its `holdEpoch` is
  at most `maxAttempts` (a build that holds it again stops the loop); this instance registered a build and the hold names
  the build that raised it, which is none of this instance's identities — its build id, its manifest hash, a workflow's
  `configHash` (never a lift onto the build that held it); this build's rank is not below the one that took the tree
  last, and it reads that build's snapshot; every point the tree rests at continues on this build's graph; its
  checkpoint opens and the values a node will read fit this build's DTOs; a mismatched model snapshot only on an
  attested or overridden build. The lift is the operator's own (`liftedTree`): `lift_at` latched, the pauses' deadlines
  moved by the time held, the hold cleared, a `StatusTrigger.LiftHold` history row with `actor: "system:hold-policy"` —
  under the tree's own lease, so two instances never both lift it.
- **`escalation`** — `true` (the inherited escalation), `false`, or `{ enabled, channel, assignees, escalateAfter,
escalateTo: { channel, assignees } }` (default `escalateAfter: hours(4)`). The `initial` notice when the tree is seen
  held, the `escalated` one after `escalateAfter` (to `escalateTo`, else the same channel and assignees), each **once
  across the cluster**: its intent is claimed through the application's `OutboundCallRepository` under the tree's own
  lease, keyed by `(tenantId, rootExecutionId, holdEpoch, stage)` — two pods never page twice, a failed send is tried
  again (at most 5 attempts), a send whose instance died is sent again by one instance. With no channel the notice is the
  structured log `hold.escalation-due`, once. No store schema changes.
- **`ttl`** — opt-in, never a default: a tree held this long is cancelled through `app.cancelHeld`'s path, its undo run
  in full, whoever owns the thread: the policy acts as an audited operator, `system:hold-policy` in the history. A cancel whose undo is blocked (`ExecutionError.HoldUndoBlocked`) leaves
  the tree held, logs `hold.ttl-undo-blocked` and sends the `escalated` notice at once. The cancel is bound to the hold
  whose `ttl` passed, in the lease store itself: its durable cancel mark is written only while, under the row's lock,
  the tree is held at that very epoch with no lift latched (`requestCancel(tree, transition, { expectedHoldEpoch })`) —
  a tree lifted meanwhile, a lift begun by another, or a tree held again under a new epoch is not cancelled and nothing
  is written (counted `gone`; the next tick decides on the new hold). `app.cancelHeld` (`agboss holds cancel`) binds
  its cancel to the hold it selected the same way.

### The channel

A `@Channel({ target: HoldEscalationNotice })` listed in `@Application({ channels })` receives each notice as its
`send` input — a `HoldEscalationNoticeDto`: `executionId`, `threadId`, `tenantId`, `workflow`, `reason`,
`heldByBuildId`, `heldAt`, `holdAge` (ms), `holdEpoch`, `stage` (`HoldEscalationStage`), `recommendedAction`,
`recommendedCommand` and `assignees` — ids and advice, never a value of the run. Its `pauseId` is the notice's key
(`hold-notice:<root>:epoch-<n>:<stage>`): the same on a resend, the channel's idempotency key. Whatever the channel
answers, the notice counts as told.

```ts no-check: a channel's send is typed by the project's generated types (agboss check writes them)
@Channel({ name: "ops-pager-channel", target: HoldEscalationNotice, ttl: days(1), deps: [Pager] })
export class OpsPagerChannel {
  constructor(private readonly pager: Pager) {}

  async send(ask: ChannelAsk<typeof HoldEscalationNotice>): Promise<ChannelOutcome<typeof HoldEscalationNotice>> {
    await this.pager.page(ask.pauseId, ask.input.recommendedAction, ask.input.recommendedCommand);
    return ChannelOutcome.awaitReply();
  }
}
```

### What `agboss check` refuses

- `[hold-policy.ttl-on-unreadable]` — a `ttl` under `checkpoint-unreadable` (a TypeScript caller does not compile it).
- `[hold-policy.action-on-unrecognised]` — a `ttl` or an `autoLift` under `unrecognised` (a TypeScript caller does not
  compile it): only an operator lifts or cancels what this build cannot name.
- `[hold-policy.ttl-without-undo]` — a `ttl` on a workflow (or one of the children it launches) with a tool that is not
  read-only or an action without `compensateWith`: a cancel there would leave an effect standing.
- `[hold-policy.invalid-channel]` — an escalation channel that is no listed `@Channel({ target: HoldEscalationNotice })`.
- `[hold-policy.invalid-duration]` — a `ttl` or `escalateAfter` that is no positive duration, a negative `minHoldAge`;
  `[limits.count-invalid]` — a `maxAttempts` that is no whole number from 1.

## Observing

- `agboss.cluster.executions.held` (0.1.2's), `agboss.cluster.executions.held.by_reason` and
  `agboss.cluster.executions.oldest_held.age` (by `reason`), `agboss.instance.holds.policy_actions` (Wiki →
  [Metrics](Metrics)) — alert on the oldest age.
- `checkReadiness()`: the `held-executions` component is `Degraded` while a tree is held, naming the counts by reason
  and the oldest hold's age, reason and instant — never an id or a value.
- Logs: `hold.auto-lifted`, `hold.escalation-due`, `hold.notice-failed`, `hold.ttl-undo-blocked`, `hold.ttl-failed`,
  `hold.policy-failed`, `hold.calls-settled`, `hold.calls-asked-again`.
- `execution.end-handed-over`: a hold or a cancelled execution's end could not be stored or read. The execution stays `running`,
  is not listed as held, and every sweep tries its end again and warns again; nothing is sent twice and no undo is lost.
  `app.stop` does not end it either while the cause lasts. One warning after a store outage needs nothing. When it repeats for one
  execution, repair what the warning names (the store, or the row it cannot read); the next sweep then ends or holds it.

The spend of a step a hold cut off is in the ledger and in the budget at once, and in the execution's record (`spend`)
only when the step ends after the lift.

An instance that registered no build (an operator's read of the store) acts on nothing. The look reads 50 held trees per
tick of the pause timers (every 5 s) and carries its cursor across ticks.

## Upgrading from 0.1.2

Nothing to do: with no `holdPolicy` the defaults apply — held trees are escalated through the log (`hold.escalation-due`)
and lifted on their own by a build proven to continue them (`restored-value-invalid`, `no-compatible-build`, and
`model-snapshot-mismatch` onto an attested build); none is ever cancelled. To be paged, list a channel of
`HoldEscalationNotice` and name it in `escalation.channel`. `agboss holds list --json` keeps `items` and adds `groups`.

## Asking a person for a missing input (`ask`)

By default a node whose required input has no value holds the tree (`required-input-missing`) before its step runs. With
`holdPolicy["required-input-missing"].ask` a person is asked for the value first, and the visit goes on with the answer:

```ts
import {
  Channel,
  ChannelOutcome,
  HoldMissingInputTask,
  HoldReason,
  type ChannelAsk,
  type HoldPolicy,
} from "@agboss/core";
import { days, minutes } from "@agboss/core/units";

// listed in @Application({ channels: [OpsAskChannel], holdPolicy })
@Channel({ name: "ops-ask-channel", target: HoldMissingInputTask, ttl: days(1) })
export class OpsAskChannel {
  send(ask: ChannelAsk<typeof HoldMissingInputTask>): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    // tell the desk which node lacks which field (`ask.input`), then wait for app.resume({ pauseId, decision })
    void ask;
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

export const holdPolicy: HoldPolicy = {
  [HoldReason.RequiredInputMissing]: {
    ask: { channel: OpsAskChannel, assignees: ["U04DESKLEAD"], timeout: minutes(30) },
  },
};
```

- **`ask`** — `true`, `false` or `{ enabled, channel, channelInterpreter, assignees, permitAnswer, timeout }`, merged field by field, the more specific
  level winning (a workflow over its application). `ask: false` is `{ enabled: false }` and turns an inherited ask off; a
  level that names a `channel` turns the ask on at that level (an application's `ask: false` under a workflow's
  `{ channel }` is on). A level that says both `enabled: false` and a `channel` is off — off wins — and the assembly warns
  `[ask.channel-ignored]` (an error under `language: { warnings: error }`). A `channel` is required
  (`[hold-policy.invalid-channel]`): a listed `@Channel({ target: HoldMissingInputTask })`. `timeout` is at least
  `seconds(1)` (`[hold-policy.invalid-duration]`); default `hours(24)`. Off by default. `agboss describe` prints the
  resolved ask of each workflow that has one (`hold ask: on via ops-ask-channel · assignees U04DESKLEAD · timeout 30 min`,
  or `hold ask: off …`), and `describe --json` carries it as each workflow's `holdAsk`. `channelInterpreter` is the
  `@ChannelInterpreter` that reads a reply in a person's own words (below); a class that is none is
  `[channel-interpreter.not-an-interpreter]`. Only one of the `assignees` may answer: a person by the id the channel verifies, or a
  member of `{ group }` ([Pauses](Pauses#who-may-answer-a-pause-that-names-assignees-1520)). Leave them out to let anyone on the
  channel answer; an empty list is `[hold-policy.invalid-assignees]`. `permitAnswer(ctx)`, when given, decides alone who may.
- **The pause** — before the step runs, so no model was called and no effect happened, **one** durable pause of
  `HoldMissingInputTask` for the visit that names every missing field, in the node's declaration order, recorded under
  the visit's ask key `<step key>:missing-input` before the channel is asked. A takeover, a resume or a lift finds the
  same pause: the channel is never asked twice in one ask. The pause tells ids only — `workflow`, `node`, `fields` (the
  missing field names) and `expected` (each field's `slot`, `dtoName` and the `producers` the analysis expected) — never
  a value of the run. For the card, each `expected` entry has a `description` (its fields and their prompts) and the ask an
  `expectedReply`: `a plain value: <whole number>`, `a line: note: <text>` for a value that may be somebody's word, or
  `a JSON object: {"order": {"orderId": <text>}}`. A card shows them
  and no Approve or Reject button: neither is an answer to this question.
  Only `workflow`, `node` and `fields` are the ask's identity: a re-entry on a build that tells the
  rest otherwise — the build that adds the missing producer edge, the obvious fix — still takes the answer. A build
  whose node lacks other fields asks another question (`pause.step-key-mismatch`). The lease is checked right before the
  ask is opened and again right before its channel is asked: a holder past its lease asks nobody. No store schema
  changes.
- **The answer** — through `app.resume({ pauseId, decision }, { actor })`, `agboss pauses answer`, a channel's reply or
  its poll, as any pause. `decision` is an object keyed by the missing fields, `{ [field]: value }`, each value the
  field's own, validated against the node's field in the running build (never a schema stored with the pause): a DTO, a
  `listOf(…)` (a polymorphic list's items told apart by their strict schema), or the current value of a `historyOf(…)`.
  Every field must be answered and nothing else named; every issue is reported at once, under its field
  (`order.amount: …`, `note: is missing`, `extra: is no missing field of the node`) as `ValidationError.DtoInvalid`, and
  the pause stays pending, so the respondent can try again. The answer is masked by the workflow's PII policies like every
  pause answer, and who gave it is in `ExecutionRecord.pauses`.
- **A free-text reply** (`app.resume({ pauseId, reply })`, an answer in the card's thread, `ChannelOutcome.replied(…)`) is read
  without a model first. A JSON object keyed by the missing fields is the answer. When one input is missing and it has
  exactly one plain field, the whole trimmed text is that field's value or nothing is: `12 items` is no number, `yes` is no flag,
  `1.000` is neither one nor a thousand, and a value inside a sentence ("do not pay ORD-17") is never picked out of it. The table
  below says what a bare reply must be; a value that may be somebody's word is answered `note: <text>`. A JSON
  object with a misspelt or a doubled key is not understood. An interpreter that is out of order is a failure to try again, never
  "not understood". What neither
  reads goes to the ask's `channelInterpreter` when it names one: by code, or by a model that is given the missing fields'
  live DTOs (a list of several classes needs a code one). What nobody can read is `PauseError.UninterpretableReply`, whose
  `expected` says what to write and whose message never repeats the reply; the pause stays pending, and the channel tells
  the person `expected`. `PauseError.ChannelInterpreterMissing` never comes from this ask.

  | Field                                                                                      | What a bare reply must be                                                                    | Else            |
  | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------- |
  | `@Integer`, `@Float`, `@DecimalString`                                                     | digits, a sign, one decimal point; not `1.000`, `1,5`, `$5`, `5 USD`                         | asked again     |
  | `@Bool`                                                                                    | `true` or `false`                                                                            | asked again     |
  | `@Enum`                                                                                    | one of the choices, letter for letter                                                        | asked again     |
  | `@Email`, `@Uuid`, `@PhoneNumber`, `@TimeZone`, `@IsoDate`, `@IsoDateTime`, `@IsoDuration` | the format from its first character to its last                                              | asked again     |
  | `@Url`                                                                                     | `http://` or `https://`, no white space, not ending in `?` or `!`                            | `field: value`  |
  | `@Text`, `@KeyText` with a `pattern`                                                       | one word with a digit in it that the pattern covers whole, however it is anchored (`ORD-17`) | `field: value`  |
  | `@Text`, `@KeyText` without one                                                            | never: "wait" is a text                                                                      | `field: value`  |
  | `@CountryCode`, `@CurrencyCode`, `@MediaType`                                              | never: `NO` is Norway, `ALL` the lek, `n/a` a media type                                     | `field: value`  |
  | a list, a nested DTO, several fields                                                       | never                                                                                        | the JSON object |

  A `field: value` reply that names the field in two lines, or repeats the card's `<text>`, asks again. In the JSON object a
  `@DecimalString` such as `"1.000"` asks again too, at any depth: it says one and one thousand. Write `1` or `1000`.

- **Same visit** — the answered values go into the path scope (producer `ask:agboss-hold-missing-input`, value id
  `ask:agboss-hold-missing-input@<node>:<visit>/<slot>`) for this node and the nodes after it, also where the visit
  writes nothing itself. `Metadata.of(value)` names `HoldMissingInputTask` as what made it, so a value built from it keeps
  it as a parent. What the visit spent reading the replies is added to its own spend.
- **What is checked** — the asked value skips the missing producer's output guardrails and judges: no producer ran. The
  consumer's input guardrails, its PII policies and every check of the node itself still apply to it.
- **Where it never asks** — a launch's copies and per-item runs never ask: their inputs come from the launch, so a
  missing one there holds the tree as without an `ask`.
- **Not answered** — a pause that expires holds the tree for `required-input-missing` and escalates, exactly as without
  an `ask`; nothing fails and nothing is undone. A channel that cannot be asked holds it the same way. The expired pause
  stays `Expired` for the audit: a late answer to it is refused (`PauseError.Closed`) and never applied.
- **A lift starts a new ask** — an explicit lift (`app.liftHold`, `agboss holds lift`, the control API — never the hold
  policy's own lift) made after the ask closed unanswered starts its next epoch: the lifted visit opens a fresh pause
  under `<step key>:missing-input@<n>`, `n` one above the newest ask of the visit, with an id of its own, so its channel
  is told again. The lift marks every pause of the tree that had closed unanswered (`@agboss/ask-lifted/<pauseId>` among
  the tree's keys, removed with the tree), and the epoch is read from the ask's own pause records and those marks: never
  from the status history, so a retention that prunes it changes nothing, and never from a clock, so two instances whose
  clocks differ agree. A lift made while the ask still waited does not mark it — once it expires the tree is held
  again. An ask that still waits, or was answered, keeps
  its key: a lift never asks twice for it. While the tree is held its waiting ask's deadline does not run out — the
  lift moves it by the time held; one that closed meanwhile is asked again after the lift. No cap. The epoch is in the
  ask's key only, never in the step's own: checkpoints, replays and cassettes of the step are as before.
- **A build that asks other fields** — a re-entry whose missing fields differ from the newest ask's (a build that
  changed the node) opens a fresh ask under the next key at once, never a refused re-entry; an answer given for the
  other fields stays with its own pause.
- **Deploys** — `agboss check --against` treats a node that may rest at an ask like any resting point: the new build must
  still read the field, as a DTO that accepts what the old one did (`resume.incompatible-answer`).
