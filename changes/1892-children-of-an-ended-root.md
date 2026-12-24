---
section: Fixed
issue: 1892
---

**The children of an ended root stop** (#1892). A child workflow on another instance stops once its root has ended, and the recovery
sweep removes rows left behind. **For a store author**: `ChildExecutionQueueRepository` has two new required methods,
`requeueIfClaimed` (one conditional update, never an insert) and `findOpen`.
