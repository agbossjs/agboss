---
section: Fixed
issue: 1689
---

**A file whose execution was marked completed after its tree was erased or collected no longer stays** (#1689). The mark and the
owner's files are removed right away when the tree is already erased or collected, and by the sweep of files otherwise (in bounded
rounds across sweeps, regardless of the order the store lists owners in; each round repeats an hour after the previous round began).
A crashed purge on S3 also leaves no completion metadata behind on `Ttl.Forever` workflows after a day. `FileOrphanSweep` has a new
optional `isGone`: a file store of your own asks it (in any order) for an owner that is marked completed and whose files are all older
than `createdBefore`, and removes the files and the mark when it answers `true` (a new case of `fileContract`). A rejection stops a
direct `deleteOrphans` call, as `isLive` does; the framework's sweep warns once for the pass, stops after three failures in a row,
and retries failed owners in the next round.
