---
section: Fixed
issue: 1616
---

**A chain of remote children longer than `maxConcurrentSteps` ends on one instance** (#1616): a child that only waited for its own
children kept its place, an `IsolatedWorker` child's process its step slot and an `AnyWorker` child its room to be claimed, so with two
slots a chain of three waited for ever. A waiting child now leaves both to the others and takes them again when it goes on.
