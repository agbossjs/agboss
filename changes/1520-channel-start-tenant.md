---
section: Breaking
issue: 1520
---

**A channel listener that names no tenant does not start where the application has many** (#1520):
`assertTakesChannelAnswers(app, { isTenantNamed })` takes a required second argument and throws `ConfigError.Option`
(`[channel.tenant-not-named]`) when the application declares a `tenantContext` and the listener was given neither a tenant nor
`allTenants: true`. Until now it started, and every answer failed with `ValidationError.TenantRequired`, so the person who
answered found out and not whoever deployed it. Migration: only for a package that implements a channel transport.
