---
section: Added
issue: 1458
---

**The fault suite fails a run in which the framework held an execution** (#1458): the invariant
`FaultInvariant.NoFrameworkHold` (`no-framework-hold`) is checked after every scenario, on `StoreHoldPoint.LeaseRaiseFrameworkHold`,
a new operation of the store history. The pods of a run are one build, so a hold there is a false alarm.
