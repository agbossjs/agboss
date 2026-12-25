---
section: Changed
issue: 1749
---

**`agboss check` accepts an undoable action that runs again after its undo** (#1749). A side path undoes an action, goes back into
the flow, and the action runs again. While the side path still owed another action, the second run counted as left open, and a
right flow was refused. The second run is a new one, and the side path does not owe it.
