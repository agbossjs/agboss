---
section: Breaking
issue: 1520
---

**A decision with a key the answer does not have is refused** (#1520): it was dropped, so a misspelt optional field changed the
meaning of an answer in silence. `app.resume` and `app.enqueueResume` (so the CLI, A2A and MCP too), `ChannelOutcome.decided` at the
first send, after a reassignment and from `poll()`, a reply's interpreter, an expiry handler's `decide(…)` and the scripted answers of a
dry run now take a decision whole or not at all, at any depth, for a `@ToolApproval` and for an `@ExternalTask` alike:
`ValidationError.DtoInvalid` names the key, and the pause waits on. A key given as `undefined` is no key. An answer recorded by an
earlier build is read as before. Migration: send only the fields of the target's `output` (or of `ToolCallApprovalDecisionDto`).
