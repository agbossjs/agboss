---
section: Added
issue: 1525
---

**Explicit spin protection of an agent's tool loop** (#1525): `@Agent({ executionLimits: { loopPolicy } })`
(or `defaults.tools.loopPolicy` on `@Workflow` / `@Application`, replaced whole by an agent's own) with
`identicalCalls` and `consecutiveErrors` thresholds (`{ remindAt?, failAt }`), `windowSize` and
`ignoreTools`. A call of the same tool with the same arguments — after the `before` hooks, key order
ignored, among the visit's latest `windowSize` calls: `A → A`, `A → B → A` and duplicates inside one
move alike — is not run at `remindAt`: the model reads a trusted `<system-reminder>` instead (the
call's record is `ToolCallStatus.Replied`); at `failAt` the run fails with `LimitError.ToolSpin`
(`limit.tool-spin`: `agent`, `tool`, `reason` — `ToolSpinReason.IdenticalCall` /
`ConsecutiveErrors` —, `count`, the loop's spend in `usage`) before any approval is asked, so a spinning
agent never pages an approver. A tool refused, failing or given invalid arguments call after call gets a
reminder beside its own guide from `consecutiveErrors.remindAt` and fails the run at `failAt`. An agent
that declares no policy runs exactly as before. `agboss check` refuses a policy whose thresholds are no
whole numbers from 2, whose `remindAt` is not below its `failAt`, whose `failAt` is above the agent's
`maxToolCalls`, whose `windowSize` is below 1 or that ignores a tool the agent does not list
(`[limits.loop-policy-invalid]`); the policy is in `agboss describe` (`loopPolicy: …`), `configHash`
and the resume contract — adding or tightening it on a resting agent is `[resume.tightened-limit]`.
`agboss eval mine-traces`, `eval score-traces` (with `--mark-anomalies`: the anomaly
`agent.tool-spin`) and `eval run` flag spin patterns in kept executions and eval cases at $0, even for
agents without a policy, and name `loopPolicy`. The agent loop's frame texts changed, so every
workflow's `configHash` changes once on upgrade.
