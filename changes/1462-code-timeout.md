---
section: Added
issue: 1462
---

**`StepError.CodeTimeout`: the code of a read-only component is cut at the cascade's timeout** (#1462, decision 102). A code `@Router` whose `route()` runs past `defaults.actions.timeout` fails its step with `StepError.CodeTimeout` (`code` `"step.code-timeout"`, facts `codeName`, `codeKind`, `timeout` and the step's coordinates) — not `ActionOutcomeUnknown`, which stays with `@Action` and its undo: this code changes nothing, so nothing is unknown and a retry is safe. The framework stops waiting; it cannot stop the code. Not yet enforced at run time: a code arbiter, judge and guardrail, `@ChannelSelector.selectChannel` and the pause hooks, which today only have to declare the cascade (`[limits.timeout-required]`).
