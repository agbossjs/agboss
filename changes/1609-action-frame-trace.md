---
section: Fixed
issue: 1609
---

**An action's frame keeps the step's trace** (#1611, #1609): code in an action that made an A2A or MCP call carried a trace derived from the root, not the step's span. The frame an action runs in now has the step's trace, as a tool's has. No migration.

**A log entry names the span it was written in** (#1609, #1610): an entry written inside a span the code of a tool, a router or another step opened itself carried the step's span, not that one. Without a `tracerProvider` such a step's entries also carried a `traceId` and `spanId` made up for outgoing calls, which no trace has: they are left out now, as an action's were. Find such entries by `rootExecutionId`. No migration.
