---
section: Breaking
issue: 1625
---

**`testWith` runs on fresh stores in memory, whatever the application lists** (#1625): a test used to keep the `storage` of
`@Application`, so it wrote to the database that storage named unless the project pointed it elsewhere.

- Every listed store is replaced before anything is constructed: the `storage` (database, cluster and objects; the TTLs, the keys
  and the compression of `@DatabaseStorage` still apply) and each store in `providers`. No two tests share a row; the instances of
  one test and the app of `recoverApp()` do. The suites `fuzzWorkflowPaths` and `verifyCrashRecovery` run on them too.
- To run on the listed stores, say so: `testWith(App, { storage: "listed" })`, or select a profile that itself names a `storage`.
  A profile that names none does not bring the listed one back, nor does a `storage` in `base.config`.
- What nothing in memory can stand in for is refused by name (`test.setup`), before any connection: a component that injects a
  store, or the connection of the listed storage, by its own class, and a child with `ChildPlacement.IsolatedWorker`.
- The workflow test `agboss generate workflow` writes runs that workflow only (`only: [XWorkflow]`).
- `testModule` keeps what its test lists.
- New option `seal: true`: a raw socket to a host outside `allowNetwork`, a datagram, another process and a worker thread are
  refused as `test.live-call-blocked`. Off by default.

Migration: add `storage: "listed"` to the tests of the database itself, to those whose application has a repository on the
storage's connection, and to those that spy on a store they list.
