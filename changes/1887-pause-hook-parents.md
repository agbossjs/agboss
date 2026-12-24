---
section: Fixed
issue: 1887
---

**The hooks of a child's pause read the right root, parent and depth** (#1887): in the code the framework runs for a resting pause — `onPauseOpened`, `onPauseClosed`, a poll, a resend, an expiry, a reply, a notice — `ExecutionContext` said that a child was its own root, without a parent and at depth 1. It now has the same `root`, `parent` and `depth` as the step that asked, at every depth.
