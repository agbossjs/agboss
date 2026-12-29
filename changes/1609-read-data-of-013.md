---
section: Fixed
issue: 1609
---

**0.1.4 reads the paused runs and the execution history that 0.1.3 wrote** (#1609): the cost category `shadow-experiment` (#1665) is new in
0.1.4, and every stored cost report was refused without it, so `app.resume`, `app.getExecution`, `app.listExecutions`, the recovery sweep and
`app.eraseData` failed with `StoreError.UnreadableRecord` on any record of 0.1.3, in every database. A category that a kept report does not
have is read as 0, and a finished child kept with no output is read with none. There is nothing to migrate. A store package needs no change:
it reads through `@agboss/core/stores`. A SQLite file that the published 0.1.3 wrote, with paused, finished, cancelled, stopped, failed and killed
runs and a payment left pending, is now part of the tests: it is read, resumed, recovered, cancelled and erased, and nothing is paid twice.
