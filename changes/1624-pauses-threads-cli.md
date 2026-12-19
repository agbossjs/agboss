---
section: Added
issue: 1624
---

**An operator or a coding agent runs the pauses and the threads of an application from the CLI** (#1624):
`agboss pauses <list|answer|reassign|timeout>` and `agboss threads <cancel|stop|pause|unpause|history>` on the stores
`agboss run` wrote (`.agboss/cli.sqlite`). `pauses list` shows a pause by its `pauseKey` and leaves its id (the right to
answer it) out unless `--include-pause-ids`; `reassign` and `timeout` take the target, the channel and the duration
(`4h`, `8wh`) by name and need `--dry-run` or `--yes`; `answer` is the answer of `agboss run` resuming a pause, with no
`--yes`. `threads cancel` and `stop` need `--dry-run` or `--yes`, `pause` and `unpause` do not; `--actor <id> [--org <id>]`
names an audited operator in the thread's status history (anonymised by `agboss erase actor`), and `--any-owner` (only
with `--actor`) reaches a user-owned thread. `agboss holds lift` and `cancel` take `--actor` too. The commands call
an `OperatorSurface`, the seam a remote control plane and an MCP front will reuse. No migration.
