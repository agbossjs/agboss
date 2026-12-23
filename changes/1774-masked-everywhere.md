---
section: Security
issue: 1774
---

**What observers, traces, logs and records show is masked wherever a value keeps it** (#1774, review 0.1.4):

- An object's keys, the fields of class instances, the entries of a `Map` and a `Set`, and an error's message, stack, cause and
  fields go through the policies; an object with a `toJSON` is shown as what it writes. Keys that become the same are kept apart
  (`<email>`, `<email>#2`). Bytes are shown as `[binary N bytes]`, a value that cannot be read as
  `<masked: the PII mask failed>`.
- Of two values that overlap, the longer is masked whole, and what it leaves uncovered of the other is masked too; a blocked value
  that is partly covered refuses the call.
- A line of the framework's log is `<masked: the PII mask failed>` when a project's detector answers with a promise, throws or
  breaks its `maxMatchLength`: such a detector cannot tell it at once. The entry's code, execution and tenant stay.
- `PiiKind.Email` reads a long run of letters and digits once; its time grew with the square of the run's length.

**Migration:** an observer that compared an event's error or class instance by identity gets a masked copy of the same class; a
project's detector is asked about the keys of a project's own data too.
