---
section: Added
issue: 1624
---

**An operator interrupts a thread as a named actor, and a pause is reassigned by component name** (#1624): `app.cancel`,
`app.stop`, `app.pause` and `app.unpause` take `actor: { id, orgId? }` (the status history names it, under #1471's actor
guard, instead of `ownerId`) and `anyOwner: true` (valid only with an `actor` and without an `ownerId`: an audited
operator reaches a user-owned thread); `app.liftHold` and `app.cancelHeld` take the `actor` too.
`ReassignPauseRequest.target` and `.channel` take the class or its kebab-case component name. A database driver may
report its schema (`StorageDriver.inspectSchema`, `StorageSchemaReport`, `MigrationSafety`): `migratedDatabaseOf`
refuses a `stop-required` step under `onlineOnly`, a schema too new or one it cannot migrate, and live leases or
instances before a stop-required step (`store.stop-required`, `store.schema-incompatible`,
`store.migration-incomplete`, `store.live-instances`), and takes `dryRun`; `SqliteDriver` reports its file without
creating it. No migration: every field is optional.
