---
section: Fixed
issue: 1458
---

A step that must not run (#1458) (a required input without a value, a restored value that no longer fits its DTO) no longer writes a failed record or undoes anything: the execution stays `running` until the drain parks it as held, so `app.liftHold` continues it from the step it was held at. `listHeld`, `liftHold` and `cancelHeld` with `executionId` and `allTenants` select only that execution; a `threadId` with `allTenants` is refused (`hold.invalid-argument`, exit 2 of `agboss holds`).
