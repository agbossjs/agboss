---
section: Breaking
issue: 1462
---

**Every action and code step has a wall-clock bound, from the cascade** (#1462): an `@Action` takes its own `timeout`, else `@Workflow({ defaults: { actions: { timeout } } })`, else `@Application({ defaults: { actions: { timeout } } })` (`ActionDefaults`, a profile may change it); there is no built-in value, and an action that has none is `[limits.timeout-required]`, naming the action and both places of the cascade. The same default is required of the other code the workflow runs: a code `@Router`, a code `@Arbiter`, a code `@Judge`, a code guardrail, `@ChannelSelector.selectChannel` and the async hooks of `@ToolApproval` / `@ExternalTask`. An action past its timeout fails as before with `StepError.ActionOutcomeUnknown`. A timeout that is no duration above 0 up to 24 hours is `[limits.timeout-invalid]` (an action's own too, which was not checked before). `ActionDefaults` is exported from `@agboss/core/flow`. Migration: add `defaults: { actions: { timeout: seconds(30) } }` to your `@Application`, or a `timeout` to each action.
