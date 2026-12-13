---
section: Added
issue: 1552
---

**A per-reason hold policy for held trees** (#1552): `@Application({ holdPolicy })` and `@Workflow({ holdPolicy })`
say per `HoldReason` what the framework does on its own about a tree it holds. The defaults never cancel: a tree held for
`restored-value-invalid`, `no-compatible-build` or `model-snapshot-mismatch` is lifted only onto a build proven to
continue it (another build id, manifest and `configHash` than the one that held it, a rank not below its last, its
snapshot read, every resting point continuing, its checkpoint opening and its values fitting; `maxAttempts` stops a
re-hold loop), under the tree's own lease and attributed to `system:hold-policy`; every reason is escalated — the
`initial` notice, then the `escalated` one after `escalateAfter` (4 hours) — to a `@Channel({ target:
HoldEscalationNotice })` once across the cluster through `OutboundCallRepository` (no store schema change), else to the
log `hold.escalation-due`; an opt-in `ttl` cancels with the full undo and stays held on `ExecutionError.HoldUndoBlocked`.
`agboss check` adds `[hold-policy.ttl-on-unreadable]`, `[hold-policy.ttl-without-undo]`, `[hold-policy.invalid-channel]`
and `[hold-policy.invalid-duration]`. New metrics `agboss.cluster.executions.held.by_reason`,
`agboss.cluster.executions.oldest_held.age` and `agboss.instance.holds.policy_actions`; the `held-executions` readiness
component names the oldest hold's age, reason and instant. `agboss holds list|lift|cancel --reason` takes all five
reasons, and `agboss holds list` groups by `(reason, heldByBuildId)` with the recommended action and command (`--json`
adds `groups` beside `items`). No migration (Wiki → Held-executions).
