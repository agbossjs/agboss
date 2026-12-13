# Held executions — the hold policy

Since 0.1.2 the framework **holds** an execution tree it cannot continue safely instead of failing it
([ADR-0040](ADR-0040-A-tree-that-cannot-be-continued-is-held-not-failed)): no step runs, nothing is undone, the
checkpoint stays as it was, and the tree waits for `app.liftHold` / `app.cancelHeld` (`agboss holds lift|cancel`).
Since 0.1.3 (#1552) the framework also **acts on its own** about a held tree, by a per-reason **hold policy**: it lifts
a tree onto a build proven to continue it, tells somebody through a channel, and — only when you opt in — cancels it
with its undo after a time. The defaults never lose money: they never cancel.

## The five reasons and their runbooks

| Reason | Why it is held | What to do | The command |
| --- | --- | --- | --- |
| `no-compatible-build` | No build alive can continue it (#1465, [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)) | Deploy a build that can, or roll back (`agboss snapshots activate --build <buildId> --dry-run`). A compatible build lifts it on its own. | `agboss holds lift --reason no-compatible-build --dry-run` |
| `restored-value-invalid` | A value restored from the checkpoint no longer fits its DTO | Deploy a build whose DTO reads the stored value again (a backward-compatible DTO, a migration). A compatible build lifts it on its own. | `agboss holds lift --reason restored-value-invalid --dry-run` |
| `checkpoint-unreadable` | No key opens its checkpoint (#1401) | Restore the PII secret that sealed it (`piiSecret` / `previousPiiSecret`), then lift. Never cancelled on a timer: its undo cannot be read. | `agboss holds lift --reason checkpoint-unreadable --dry-run` |
| `required-input-missing` | A node's required input has no value | Deploy the fix of the graph that produces it, then lift. | `agboss holds lift --reason required-input-missing --dry-run` |
| `model-snapshot-mismatch` | A provider served another model snapshot than the attested build sealed (#1461) | Re-attest the build so that it seals the served snapshot (`agboss build`), or roll the provider back. An attested build of another manifest, or an explicit override, lifts it on its own. | `agboss holds lift --reason model-snapshot-mismatch --dry-run` |

`agboss holds list` groups the held executions by `(reason, heldByBuildId)` with the count, the oldest age and the
recommended action and command of each group (`--json`: `items` as in 0.1.2, plus `groups`); `--reason` takes all five
reasons on `list`, `lift` and `cancel`.

## The policy

`@Application({ holdPolicy })` and `@Workflow({ holdPolicy })` set it per reason; a workflow's field wins over its
application's, the application's over the defaults (field by field, as `defaults` do). The policy of a held tree is the
one of its root workflow.

| Reason | Default |
| --- | --- |
| `restored-value-invalid` | auto-lift, escalation |
| `no-compatible-build` | auto-lift, escalation |
| `model-snapshot-mismatch` | auto-lift (an attested or overridden build only), escalation |
| `checkpoint-unreadable` | escalation; `ttl` refused |
| `required-input-missing` | escalation |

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
  in full (`ownerId: "system:hold-policy"`). A cancel whose undo is blocked (`ExecutionError.HoldUndoBlocked`) leaves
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
  `hold.policy-failed`.

An instance that registered no build (an operator's read of the store) acts on nothing. The look reads 50 held trees per
tick of the pause timers (every 5 s) and carries its cursor across ticks.

## Upgrading from 0.1.2

Nothing to do: with no `holdPolicy` the defaults apply — held trees are escalated through the log (`hold.escalation-due`)
and lifted on their own by a build proven to continue them (`restored-value-invalid`, `no-compatible-build`, and
`model-snapshot-mismatch` onto an attested build); none is ever cancelled. To be paged, list a channel of
`HoldEscalationNotice` and name it in `escalation.channel`. `agboss holds list --json` keeps `items` and adds `groups`.
