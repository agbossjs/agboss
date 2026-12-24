---
section: Fixed
issue: 1609
---

**An instance lets a tree's stream recorder go when the last execution of the tree stops on it** (#1613, #1609): a worker that ran a child of a tree whose root ends on another instance, and an instance that lost a run's lease, kept the tree's recorder and the steps it had heard begin for the life of the process. They are released when the root stops or the last execution of the tree that runs there pauses, ends, fails or is handed over. No migration.
