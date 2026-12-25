---
section: Fixed
issue: 1859
---

**A child workflow on a queue stops with its tree (#1859).** A child with `ChildPlacement.AnyWorker` looked for a pause, a stop or a cancel only every 10 seconds, so it could start more steps, and pay, after `app.pause`, `app.stop` or `app.cancel` had answered. Its worker now reads the tree's marks before every step, not only when it claims the child (#1882): one store read per step. A question to a person (an external task) is not sent by a paused or stopped tree either: it is asked after `app.unpause`. A child of a paused tree is not claimed again until `app.unpause`, and then goes on at once. If the store does not answer, no step starts, and the child is tried again after a wait that grows to a minute.
