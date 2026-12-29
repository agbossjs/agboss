---
section: Fixed
issue: 1609
---

**A pod of the fault suite whose store calls have no time limit still hands its tree over when the store gives a call up** (#1609). `faultSuite` starts most pods without the time limit of the framework's store calls, so that a frozen pod's held call can be answered after its thaw. It took the whole guard away with it: a timeout of the store's own (MongoDB, while the transaction of a killed pod holds a document's lock) failed the run and undid its steps, which production never does, and scenario 21 failed on a store that is sound. Now such a pod loses the time limit and nothing else.
