---
section: Added
issue: 1571
---

**The hold policy can ask a person for a missing required input** (#1571): `@Application({ holdPolicy })` /
`@Workflow({ holdPolicy })` take `"required-input-missing": { ask: { channel, assignees?, timeout? } }` and the built-in
`HoldMissingInputTask` (`HoldMissingInputAskDto`, `HoldMissingInputFieldDto`, `HoldMissingInputSuppliedDto`). Where a
node's required inputs have no value, the visit opens **one** durable pause that names every missing field before its
step runs — under the visit's ask key, so a takeover or a resume never asks twice, and matched by its identity
(workflow, node, fields) only, so a build that adds the missing producer edge still takes the answer — instead of
holding the tree. The answer, `{ [field]: value }`, given through `app.resume`, `agboss pauses answer`, a `@Channel`'s
reply or its poll, is validated against each field of the node in the running build (a DTO, a `listOf`, a `historyOf`;
every issue reported under its field, an invalid answer leaving the pause pending), becomes the field's value for the
node and those after it (made by `HoldMissingInputTask`, as `Metadata` tells), and the visit goes on. A pause that
expires unanswered holds the tree as before; an explicit lift after it closed asks again under the next epoch of the
ask's key (`…:missing-input@<n>`, read from the ask's own pauses and the lift's own marks, so a pruned history never lowers
it), the expired pause kept for the audit; a build that asks other fields opens a fresh ask. Naming a `channel` at a level turns the ask on there,
the more specific level winning; `enabled: false` beside a `channel` on one level is off and warns
`[ask.channel-ignored]`. `[hold-policy.invalid-channel]` and `[hold-policy.invalid-duration]` check the ask, `agboss
describe` prints the resolved ask of each workflow (`holdAsk` in `--json`), and `agboss check --against` checks a node
that may rest at one. A step that took an earlier pause's resume and stops at a later interrupt of its own is now seen
as waiting. Off by default; no store contract change, no migration.
