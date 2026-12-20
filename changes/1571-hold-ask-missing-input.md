---
section: Added
issue: 1571
---

**The hold policy can ask a person for a missing required input** (#1571): `@Application({ holdPolicy })` /
`@Workflow({ holdPolicy })` take `"required-input-missing": { ask: { channel, assignees?, timeout? } }` and the built-in
`HoldMissingInputTask` (`HoldMissingInputAskDto`, `HoldMissingInputSuppliedDto`). Where a node's required input has no
value, the visit opens one durable pause per missing field before its step runs — under a step key that names the field, so
a takeover or a resume never asks twice — instead of holding the tree. The answer, given through `app.resume`,
`agboss pauses answer` or a `@Channel`, is validated against the node's field in the running build (a DTO, a `listOf`, a
`historyOf`; an invalid one leaves the pause pending), becomes the field's value for the node and those after it, and the
visit goes on. A pause that expires unanswered holds the tree as before. `[hold-policy.invalid-channel]` and
`[hold-policy.invalid-duration]` check the ask, and `agboss check --against` checks a node that may rest at one. Off by
default; no store contract change, no migration.
