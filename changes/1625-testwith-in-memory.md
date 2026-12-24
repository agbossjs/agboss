---
section: Breaking
issue: 1625
---

**`testWith` runs on fresh stores in memory, whatever the application lists** (#1625): a test used to keep the `storage` of
`@Application`, so it wrote to the database that storage named unless the project pointed it elsewhere.

- Every listed store is replaced before anything is constructed: the `storage` (database, cluster and objects; the TTLs, the keys
  and the compression of `@DatabaseStorage` still apply) and each store in `providers`. No two tests share a row; the instances of
  one test and the app of `recoverApp()` do. The suites `fuzzWorkflowPaths` and `verifyCrashRecovery` run on them too.
- To run on the listed stores, say so: `testWith(App, { storage: "listed" })`. No profile does: `{ profile: "prod" }` checks the models and the limits of
  production, not its database. With both, the storage the profile names is opened.
- What nothing in memory can stand in for is refused by name (`test.setup`), before any connection: a component that injects a
  store, or the connection of the listed storage, by its own class, and a child with `ChildPlacement.IsolatedWorker`.
- The workflow test `agboss generate workflow` writes runs that workflow only (`only: [XWorkflow]`).
- What only a left-out workflow lists in `providers` is no longer constructed at the start of a test with `only`, so a repository on the listed
  connection does not have to be stood in for there. A workflow of the test that injects it still gets it. A test that asks for such
  a class itself (`app.get`) gets one made then: its `onInit` and `onStart` do not run.
- `testModule` keeps what its test lists.
- New option `seal: true`: a raw socket to a host outside `allowNetwork`, a datagram, another process and a worker thread are
  refused as `test.live-call-blocked`. Off by default.

Migration: add `storage: "listed"` to the tests of the database itself, to those whose application has a repository on the
storage's connection, to those that spy on a store they list, and to those whose profile names a test database.

**`agboss test --profile <list>` reaches the tests** (#1625): the option was declared and changed nothing. It sets `AGBOSS_TEST_PROFILE`, the profile of every `testWith` that
names none; the profile's settings apply, a storage it names is not opened. A test with `storage: "listed"` has to name its own profile when the
option is used, `profile: "test"` for the one it had: the option never says which database a test opens. The proofs of `--fuzz` and `--chaos` run on it as well.
