---
section: Fixed
issue: 1656
---

**A `@ToolApproval` with no `input` reads a reply as an approval** (#1656): the approval of any tool
got the question role's prompt and a bare boolean `approved` tool, so the approve / refuse guidance of
#688 never reached its model interpreter. It now gets the approval prompt and a `decision` tool that
names `approve` or `refuse`. It cannot change a call whose shape it does not know, so a yes with a
limit ("ok but only up to $500") is not understood (`PauseError.UninterpretableReply`, the pause stays
pending) — never an approval of the call as asked. Name an `input` on the approval to get capped
approvals. No migration.
