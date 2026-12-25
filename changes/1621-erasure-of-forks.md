---
section: Added
issue: 1621
---

**An erasure follows the live forks of what it erases** (#1621): a live fork (`app.fork`) holds a copy of its source's data, so
`app.eraseData` for a thread or an owner now also erases the whole thread of every live fork, over forks of forks, whoever owns
the fork.

- The report names those threads (`forks`: thread, erasure job, erased or not). The request is `completed` only once the data
  of all of them is gone; until then it is `waiting-for-forks` (`agboss erase` exits 4 with `erase.waiting-for-forks`) and the
  recovery sweep ends it.
- A live fork whose source an erasure blocks, is erased or is no longer known (`ForkSourceGoneError`) is refused as its id is
  claimed, and nothing is started.
- **A store of your own**: `ExecutionIdentity.forkedFrom` names a fork's source, `ExecutionLeaseRepository.forksOf` reads the
  forks of a tree, and a store that collects fence rows keeps one that a fork which is not erased names. The lease contract
  proves all three. The SQLite column `agboss_tree_fences.forked_from` is added when the file is opened.
