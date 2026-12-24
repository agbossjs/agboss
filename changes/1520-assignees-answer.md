---
section: Breaking
issue: 1520
---

**Only an assignee may answer a pause that names assignees** (#1520): a pause's `assignees` were told to its channel and to
`permitAnswer`, and nothing checked them. The core now refuses anybody else with `PauseError.PermissionDenied` before the answer
is read, by `app.resume`, `app.enqueueResume` or a `poll`, and the same for `app.reassignPause` and `app.setPauseTimeout`; the
pause stays pending. A text is a person; `{ group: "<chat, channel or team id>" }` is a group, whose members the pause's channel
proves with `verifiedActor` (`@agboss/core/channel-transport`); an `orgId` on an entry, or a channel's own, holds everybody to one
organisation and stays with the pause when it is moved. A channel says what it verifies in `verifies`, and a pause it could
verify nobody for fails at the ask. A target or a channel the build does not have refuses the answer. A target's `permitAnswer`
decides alone, as before; the hold policy's ask takes one too (`ask.permitAnswer`). An operator overrides with `anyAssignee: true`
(`--any-assignee`). `[]` from `assign()`, an expiry's `reassign` or the hold policy (`[hold-policy.invalid-assignees]`) is an error.

Migration: name a group as `{ group }`, never as a text (a Telegram group chat, a Slack channel, a GitHub team), and upgrade the
channel packages with the core. Return `undefined` from `assign()` for nobody in particular. A pause already open for a chat's or a
team's id is answered by nobody: `agboss db check` lists the open pauses that name persons; reassign such a one with
`agboss pauses reassign <pauseId> --assignee-group <id> --any-assignee --answered-by <you> --yes`, or give its target a `permitAnswer`.
A store of your own keeps `assigneeGroups` and `assigneeOrgId` as it keeps `assignees`, and compares `seen` when a poll's answer is
recorded: `resolveOnPollByTenantIdAndPauseId(…, actor, seen)` has a required `seen` after the `actor`. The contract suite has a case for each
write, each read and each compare-and-set ("whom a pause is for"): a store that loses a group on one of them lets anybody answer.

Stop every instance of 0.1.3 or older before you migrate the store, idle ones too: the schema is checked when a store is opened, so
an instance that is connected goes on. It does not know groups and organisations and checks no assignee: it lets anybody answer
such a pause, and what it writes back has lost whom the pause is for. An instance started after the migration is refused by the store.
