---
section: Fixed
issue: 1609
---

**An action's frame keeps the step's trace** (#1611, #1609): code in an action that made an A2A or MCP call carried a trace derived from the root, not the step's span. The frame an action runs in now has the step's trace, as a tool's has. No migration.
