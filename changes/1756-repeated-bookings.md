---
section: Breaking
issue: 1756
---

**`agboss check` refuses a flow that can leave an undoable action open** (#1756). These kinds of flow passed, or ended the check:

- **An action with `compensateWith` that can run several times** (a loop, `.forEachItem`, copies in `.inParallel`), with a side
  path that runs its undo action. One visit of the undo action undoes the newest run only, and the others stayed without a word.
  This is now `[flow.uncompensated-action]`, or `[flow.uncommitted-action]` with `committedBy`.
- **A flow with too many combinations of open actions**, for example 17 undoable steps that a router runs or skips. The check
  stopped at 20,000 states and said nothing. Now such a flow is checked action by action (#1749) and gets its real findings.
  Only actions that share **one** undo action must be checked together: about eleven such steps are refused with
  `[flow.analysis-too-large]`, also when the flow is right.
- **An action whose `committedBy` names itself**, or the same action as its `compensateWith`. The first was never undone; of the
  second, one visit undid the newest run and committed the others. Both are now `[action.self-compensation]`.

A right flow whose side path leads back to the failed step no longer runs the check out of memory.

**Migration.** For an action that can be open several times: run it in a child workflow of its own, or leave out that `.onError`
(the framework then undoes every run and the execution fails), or, in a loop, commit it before the next run with `committedBy`.
For a `committedBy` that names the action itself or its undo action: name a later action that commits it, or leave it out.
For a flow that is too large: give each action an undo action of its own, let the action decide inside itself instead of a router
that skips it, commit a group of actions earlier, or move a group into a child workflow. See `wiki/Rollback.md` and `wiki/Saga-And-Cancellation.md`.
