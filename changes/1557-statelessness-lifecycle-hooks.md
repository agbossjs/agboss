---
section: Fixed
issue: 1557
---

**The statelessness checks know every lifecycle hook the container calls** (#1557): the lint rule
`agboss/no-component-state` and the `agboss check` rule `[state.instance-field]` allowed a field to
be set in `onInit`, `onReady`, `onBeforeDestroy` and `onDestroy` but reported one set in `onStart`
or `onStop`, and an observer with `onStart` or `onStop` was refused as `[observer.unknown-hook]`.
All six hooks (`onInit`, `onStart`, `onReady`, `onStop`, `onBeforeDestroy`, `onDestroy`) are hooks
for all of them now, and the SQLite gate and the bounded store calls no longer queue `onReady` or
`onBeforeDestroy` as store operations. No migration.
