---
section: Fixed
issue: 1689
---

**An erasure that is completed also leaves nothing that says that an erased execution ended** (#1689). The file store keeps,
for each execution that ended, its ids, its workflow and when it ended, so that its files go in their time.

- The file store on a local disk kept it for an erased execution that had no file, until the next sweep of the files.
- On a local disk, a process that died while it wrote left a `.tmp` file for good, and one cut short among the ended executions
  stopped every sweep of the files. The sweep now passes over them and removes those older than 30 minutes.
- A file saved long after the end of an execution that had kept none was never removed by its `ttl` while the execution's record
  stayed. It now goes in its time, counted from the first look of the sweep half an hour after it was saved.
