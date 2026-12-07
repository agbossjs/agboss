---
section: Changed
issue: 995
---

**`testAgent(Agent)` runs an agent whose input is a `historyOf(...)` with no workflow, and `testAgent(Agent, { workflow })` needs no copy of the application's `defaults`** (#995): the one-agent workflow gives the agent's `historyOf(X)` field as `X` at its start; a `{ workflow }` test gets the test runner's `maxTokens` and action `timeout` for the bounds neither its `defaults` nor the workflow name (the workflow's own, then the test's, win). No public name changes.
