---
section: Breaking
issue: 1465
---

**An agent loop's checkpoint names its answer by variant, not by position** (#1465): `AgentLoopState.answeredWith` holds the names of the answer tools a value was answered with (`answer-draft-dto`), no longer their positions in the agent's answer list, so a checkpoint is read by a build that reordered or extended a `oneOf`. A checkpoint written by an earlier 0.1.2 development build is not read (no migration, decision 24). For the Upgrade Guide.
