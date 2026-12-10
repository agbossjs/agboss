---
section: Changed
issue: 1356
---

**Mutation testing no longer runs in a pull request's CI** (#1356): a change that touched every shard ran for 7 hours. The
shards a change touches run locally before the merge (`npm run mutation:touched`, which replaces
`npm run test:mutation:changed` and also runs the Timeout check), and every shard runs cold in the nightly workflow
(`mutation-nightly.yml`). `ci.yml` has five jobs under `check`; the `MUTATION_BLOCKING` repository variable is gone. Migration:
run `npm run mutation:touched` before you merge.
