---
section: Changed
issue: 1467
---

**`gate check --pr` vouches only for items in a declarative subset; the rest are deferred** (#1467, Decision 125): the
source digest of a case, a suite's policy or a judge is held on `--pr` only when its whole closure is written in a positive
grammar (literals, object and array literals, own pure functions and classes, the framework's builders). An item outside it is
listed as deferred (`result.deferredItems`, `[eval.item-deferred]`, `[eval.approved-source-left-subset]` when an approved
source left the subset) and the protected gate verifies it after human review; integrity findings (unsigned, orphaned,
forked, signature) still fail with exit 7. `eval approve` signs such an item instead of refusing it. The denylist guards are
gone. No migration.
