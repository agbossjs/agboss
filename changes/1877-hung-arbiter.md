---
section: Fixed
issue: 1877
---

A quorum's arbiter that runs past its `timeout` fails the launch with `StepError.CodeTimeout`, as one that throws fails it with `StepError.Arbiter` (#1877). Before, the answer it could not judge only left its place empty, as if it had been rejected: the quorum went on with the other answers, or ended as `StepError.QuorumNotReached`, and nobody was told that the arbiter hung. `.onError(StepError.CodeTimeout, …)` right after the join takes it. A judge, a router or a guardrail that hangs in a branch stays that branch's own failure, and what every branch paid is counted as before.
