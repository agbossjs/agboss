---
section: Breaking
issue: 1520
---

**Only an assignee may answer a pause that names assignees** (#1520): a pause's `assignees` were told to its channel and to
`permitAnswer`, and nothing checked them, so each channel had to. The core now refuses anybody else with
`PauseError.PermissionDenied` before the answer is read, whether it comes by `app.resume`, `app.enqueueResume` or a `poll` that
names an actor; the pause stays pending. A target with `permitAnswer` decides alone, as before. Migration: assign the ids your
channel verifies (`actor.id`), not a group's name; for a group, leave `assignees` out or look the person up in `permitAnswer`.
