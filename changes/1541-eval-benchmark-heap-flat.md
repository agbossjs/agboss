---
section: Fixed
issue: 1541
---

**A long eval run's memory stays flat** (#1541): the eval worker pool now turns the event loop once after each attempt. A run on in-memory stubs awaits only promises, so the loop never turned and the cleanup of every composed abort signal never ran; the heap grew about 2 MB per case and the 5000-case benchmark died at 4 GB. After a full GC the heap at 400 cases is about 319 MB instead of 1372 MB.
