---
section: Fixed
issue: 1861
---

**`app.stop` of a tree with a queued child undoes nothing (#1861).** The parent took the stopped child for a failed one: it ran the compensations and ended the tree as failed. The tree now ends `stopped` and keeps what its steps did. Before a parent undoes anything because a child failed, it asks whether the tree was stopped; if the store does not answer, it waits and asks again. `app.cancel` undoes each step once, as before.
