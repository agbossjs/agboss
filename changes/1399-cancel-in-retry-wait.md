---
section: Fixed
issue: 1399
---

**A cancel ends the wait before a retry at once, and a cancelled run asks no fallback** (#1399, review 0.1.4). A model
call that waited for its next attempt (a backoff, a `Retry-After`) held a cancel until the wait was over; with no
`rateLimitPolicy` the next attempt was then sent all the same. And a call that carried only the execution's signal
(`app.cancel`) could go on to the paid fallback: on every driver with no rate limit, and with one on
`OpenAiCompatibleDriver` and `OpenRouterDriver`, whose client calls a request that was given up a broken connection. Now
the call fails at once with the cancel: no attempt, no fallback. 0.1.3 has this defect.
