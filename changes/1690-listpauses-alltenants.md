---
section: Added
issue: 1690
---

**`TestApp.listPauses` takes `{ allTenants: true }` in its types** (#1690): an application without a `tenantContext` can now
list the pauses of every tenant with `{ allTenants: true }` (never together with a `tenantId`), as the runtime always
allowed; existing `listPauses()` and `listPauses({ tenantId })` calls compile unchanged. `ChannelSimulator` calls it
typed, without `Reflect.apply`.
