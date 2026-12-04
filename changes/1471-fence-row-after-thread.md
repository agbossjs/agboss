---
section: Breaking
issue: 1471
---

**A tree's fence row is born by a claim that carries a key** (#1471): a root claimed with neither owner nor thread (its thread id is minted afterwards) keeps its execution id in `execution_ids` and writes no `agboss_tree_fences` row, so a refused or exhausted minted thread id leaves no tree row; the claim that names the thread births it. A tenant erasure reads the tenant's roots from `execution_ids` as well as from the fence rows, so a tree with no row (a crash between the first claim and the thread-bound claim) is still found and marked erased. A lease store written outside the core: write the fence row only for a claim with `ownerId` or `threadId`, and let `treesOfScope` of a tenant scope also return the roots of `execution_ids` that have no fence row.
