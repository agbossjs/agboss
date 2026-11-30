---
section: Changed
issue: 1356
---

**The four SQLite mutation shards are at 100 %** (#1356): the clean attempt, the gate, the guard, the open of a file, the
file's mutex, the hold of a `runOnce`, the transaction handle, the lock wait, the cluster lease over a database row, the
outbound call store and the child queue have unit tests that pin what each does — which call waits behind a hold, which
error is refused and in which words, how often and for how long a busy answer is tried again. Where a check could never
differ from its absence it was rewritten to say so (a marker kept in a set, a default left out, an invariant read with
`definedOf`). No behaviour changes in any state a store can reach. No migration.
