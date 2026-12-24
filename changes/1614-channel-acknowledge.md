---
section: Breaking
issue: 1614
---

**A channel transport records an answer and acknowledges at once** (#1614): `channelTransportContract` now asks a transport to use
`app.enqueueResume` (`ChannelTransportApp` has no `resume` and no `listPauses`), to acknowledge with a 2xx what is refused for
good — a refused person was a 4xx — and to answer a 5xx only for a failure a redelivery may outlive, whose redelivery is then
recorded once. New in `@agboss/core/channel-transport`: `channelRefusalOf(error, { answeredAt, now, retryFor? })` tells the two apart with a typed reason, and
one reason is not final: `not-possible-now` (`mayPass: true`: this build has not the pause's channel or may not continue the
execution, or a hook, a directory or an interpreter failed) is told to the person once ("it may still count; you need not answer again") and answered with a 5xx, so the redelivery
may be taken. No answer is asked for again for ever: five minutes after it was given (`ANSWER_RETRY_FOR`) one that still fails is
acknowledged, and the person is told that nobody could confirm it — never that it was not taken, since a store that failed after its write
recorded it; the contract has a case for that. `retryFor` must be a finite time of more than zero: `assertTakesChannelAnswers(app, { isTenantNamed, retryFor? })` refuses any other at the start (`ConfigError.Option`). A transport whose vendor never delivers again sets `neverRedelivers: true` on the contract's target, which then demands that the person is told at once that nobody knows whether the answer was saved. An answer whose entry in the answer log cannot be written counts and no longer fails the call
(`pause.answer-log-failed`). An answer to an open pause whose channel was renamed is no longer dropped in silence: `findChannelPauses` rejects, and
the log names both channels (a pause of another application on the same store is still not found);
`assertTakesChannelAnswers` refuses to start a listener on an instance whose recorded answers nobody continues.
`FakeTransportApp` has `enqueueResume`, `failWith`, `recordThenFailWith`, `forgetPause`, `renameChannelFrom` and `lookups`; a harness has `redelivery(request)`. A wake-up of the workers that fails after an
answer was recorded no longer fails `app.enqueueResume` (`resume.wake-failed` in the log). An error that names a pause whose reply
could not be read names it by its key, never its id. Migration: only for a package that implements a channel transport.
