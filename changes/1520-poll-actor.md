---
section: Added
issue: 1520
---

**A channel's `poll()` can say who answered, and hand on a person's reply** (#1520): `ChannelOutcome.decided(value, { actor })`
and the new `ChannelOutcome.replied(text, { actor? })` (`ChannelPollOutcome`, the return type of `ChannelHandler.poll`) carry
the person the channel's system verified. The actor is checked before anything reads or writes it — key texts only, a
delegate's pause only, the target's `permitAnswer` asked, fail closed — and a refusal (or a reply the `@ChannelInterpreter`
cannot read) leaves the pause pending and logs `pause.poll-rejected`. A recorded actor lives only in the actor-indexed pause and
history rows, under the `agboss_actor_rewrites` write guard, and `app.eraseData({ actorId })` reaches it; an approval's `by` stays
`"an approver"`, and a polled reply's interpreter spend reaches the step. `PausedExecutionRepository.resolveOnPollByTenantIdAndPauseId`
(and `resolveOnPollChange` of `@agboss/core/stores`) take an optional trailing `actor`, the answer's own `actor` never read; a
store of your own keeps it as the answer's actor, guarded and indexed like any other. `app.listPauses({ pauseId })` (and
`PauseFilter.pauseId`) finds a pause by its id, across tenants with `allTenants: true`, on a new SQLite index
`pauses_by_pause_id`. `channelTransportContract` in `@agboss/core/testing/contracts` is the published suite of a channel
transport package, and `@agboss/{mysql,github,telegram,slack}` are in the CLI's provenance table and the release train.
