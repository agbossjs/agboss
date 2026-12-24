---
section: Breaking
issue: 1520
---

**A channel listener that names no tenant does not start where the application has many** (#1520): where the application
declares a `tenantContext`, the check of the listener's start, `assertTakesChannelAnswers(app, { isTenantNamed })`, throws
`ConfigError.Option` (`[channel.tenant-not-named]`). Every answer would fail, and the person who answers would be the first to
notice. `channelTransportContract` has a case for it: `context.isTenantNamed` tells a harness whether to name one. Migration:
only for a package that implements a channel transport.
