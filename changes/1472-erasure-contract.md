---
section: Added
issue: 1472
---

**The erasure contract** (#1472, #1453 decisions 25 and 46): `storeConformance({ …, erasure: { name, reset?, world(context) } })` and `erasureContract(target)` (`@agboss/core/testing/contracts`; `ErasureTarget`, `ErasureWorld`, `ErasureStores`, `RawRow`) prove erasure on raw rows: a canary is planted through the store API in every payload and identity field of every record the stores hold, for two tenants, two owners each and two actors per tenant; a tenant, an owner, a thread or an actor is erased and the backend's own rows — never its API — are swept: the subject's canary is nowhere, every other is where it was, the tombstoned stores keep their keys. A personal column of the data map that no canary reaches fails by name. Fault cases: a writer frozen when the erasure ran and thawing after it, an instance dying inside each store of an erasure and another finishing it with one report, a start meanwhile, a repeated request, an actor who is the one assignee of an open pause. A set that gives no `erasure` shows one skipped case, `erasure is not proven`. `
