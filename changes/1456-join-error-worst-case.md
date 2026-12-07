---
section: Fixed
issue: 1456
---

**The worst case of a flow counts a launch's branches on its `.onError` side path too** (#1456, Decision 98): a join that fails (a quorum not met, an `@Arbiter` error, a `LimitError`) takes its `.onError` handler after every branch of the launch may have run, so `limits.max-steps-too-low` / `limits.max-steps-below-worst-case` and the default `maxSteps` read that longer path (`mostRunning` takes `EdgeKind.JoinError` as it takes `EdgeKind.Join`); the shortest path (`alwaysRunning`) is unchanged, since a fail-fast join can end before the branches finish. A flow that sets `maxSteps` by hand and has a launch with an `.onError` may now need a larger one. The generated-program soundness test holds S5 on that path with no switch.
