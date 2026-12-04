---
section: Breaking
issue: 886
---

**The `tools` of a multi-turn eval case judge every turn, not the last** (#886, decision 24): `required` is met by a call in any turn, a `forbidden` call or a broken invariant in any turn fails the run — an earlier turn's forbidden call no longer hides behind a clean last turn, and an earlier turn's required call no longer fails as "not called". A failure of a later turn names it (`delete-order-tool called (forbidden) in turn 0`). A single-turn case reads the same as before. Added: `turn(input, { tools })` and `EvalTurn.tools` — what one turn's own calls must be, read on that turn's calls alone. The turn's `tools` and its pause scripts are part of the case's protected surface (#1466) and of its `caseHash`. A multi-turn case signed under the old meaning must be re-approved.
