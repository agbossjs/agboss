---
section: Added
issue: 866
---

**An eval run report keeps an agent's explicit `modelSnapshot`, and a model pinned by a snapshot is no longer listed as a `model-alias`** (#866, decision 63): `EvalModelUse` (`@agboss/core/eval`, the `models` of the run report) gains `modelSnapshot?`, set from the agent's `modelSnapshot` setting and absent for a model named by a dated ID alone or an alias; `unpinnedDependencies` of a drift finding lists only models with no snapshot, and a moved or added snapshot counts as a changed manifest (`RegressionDetected`, never provider drift).
