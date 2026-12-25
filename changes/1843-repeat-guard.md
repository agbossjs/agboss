---
section: Added
issue: 1843
---

**Deterministic tool repeat guard for unknown or withheld calls** (#1843): while a tool has an
unsettled unknown outbound call or a withheld answer in an execution, the agent loop refuses
repeating that tool with canonical-equal arguments (`tool.repeat-unknown-outcome` /
`tool.repeat-withheld`). Different arguments still pass, and an outbound call settled as not
executed may be called again.
