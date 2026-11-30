---
section: Changed
issue: 1356
---

**The `sqlite-stores` mutation shard is four shards** (#1356): the one shard of 1324 mutants was cancelled at the 240-minute job limit of a cold run (run 46294883581) and never scored; it is split by file into `sqlite-stores` (the lease and fenced-effect stores, the attempt, the cancel mark), `sqlite-tx` (the mutex, the hold, the transaction handle), `sqlite-gate` (the gate, the guard, the open, the cluster's lease mirror) and `sqlite-calls` (the lock wait, the outbound-call store and its tables, the queue's claim), about 250 to 350 mutants each, on the same tests and at the same 100 % threshold. No source changes.
