---
section: Added
issue: 1565
---

**Every notice a channel is told carries the pause's `externalRef`; the transport contract proves it** (#1565, follow-up of
#1520): `ChannelPauseClosedEvent`, `…AnswerNotTakenEvent`, `…TimeoutChangedEvent`, `…ExpiringEvent` and `…JoinFailedEvent`
(and `…ReassignedEvent`, as before) carry `externalRef` — the ref the channel's `send` returned — so a pod that did not send the
card finds it from the event alone; a pause with no ref (or an empty one) is told with no `externalRef` key, and the channel
makes the notice a no-op. `@agboss/core/testing/contracts` exports `FakeTransportApp` (now with `resolve(Clock | Logger |
RateLimitRepository)` and `recordExternalRef`), `TRANSPORT_PAUSE`, `TRANSPORT_TENANT` and `TransportDelivery`;
`channelTransportContract` adds the binding check (an answer off the pause's card is not resumed, by webhook and NAT-free),
the notice on a second pod by `externalRef`, a notice with no ref as a no-op, and, for a vendor with a shared-secret header
(`secretHeader`), a missing or wrong secret refused `401` before the body is read. `ChannelTransportHarness` has two required
members, `externalRef` and `anotherPod()`. `@agboss/core/testing` exports `testSecret(value)`, a resolved `Secret` for a test.
`RUNTIME_CLOCK` stays the stores' token: satellites inject `Clock`. No migration for an
application; a transport package's harness adds `externalRef` and `anotherPod`.
