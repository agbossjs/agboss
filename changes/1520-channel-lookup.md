---
section: Fixed
issue: 1520
---

**A channel finds its own message whatever the PII policies mask** (#1520): `app.listPauses` masks every text of a
pause, `externalRef` included, so a policy that masks phones changed a message's id and a channel no longer recognised
its card. The listing stays masked. A channel transport package looks its pause up with `findChannelPauses(app, { channel,
pauseId?, externalRef?, anyStatus?, tenantId? | allTenants?, cursor?, limit? })` from the new entry `@agboss/core/channel-transport`, which gives the
routing fields only, the reference as `send` returned it; a query that names no channel is refused, and one that names no tenant in
an application of many (`ValidationError.TenantRequired`; `allTenants: true` says every tenant). The
entry is not for projects: `agboss/no-internal-import` refuses it. No migration for an application.
