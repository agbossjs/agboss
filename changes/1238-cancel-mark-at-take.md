---
section: Fixed
issue: 1238
---

**A lease take fails closed when the cancel mark cannot be read** (#1238): a lease take that cannot read the tree's marks no longer reads that as "no cancel": the take rejects with its lease released, so a late answer is not recorded into a tree that is ending or being erased. The recovery and sweep looks stay resilient.
