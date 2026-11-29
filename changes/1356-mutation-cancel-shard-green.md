---
section: Changed
issue: 1356
---

**The `cancel` mutation shard is at 100 %** (#1356): the stop, pause and unpause of a thread (`app.stop`, `app.pause`,
`app.unpause`), the request a tree's keys and lease row keep, the holder's watch over it, the tree an operator's pause froze
and the errors of a stop, a pause and a lost lease have unit tests that pin what each does — what is admitted and refused
first, what is written for which tree, which error ends the run. The shard runs them through its own vitest config
(`vitest.mutation-cancel.config.ts`). No behaviour changes. No migration.
