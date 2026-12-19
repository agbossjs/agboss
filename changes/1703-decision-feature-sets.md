---
section: Added
issue: 1703
---

**Decision feature sets with per-feature versions** (#1703): `defineFeatures({ group?, tags?, features: { id: Decision.boolean | choice | score(…) } })`
returns a frozen `FeatureSet` (a value, not a component; `joinFeatures` joins a catalog split across files, `set.pick({ groups?, tags?, ids? })`
asks a part). `model.decide({ state, features })` takes exactly one of `questions` or `features` in a tool's or action's
`DecisionModel`, a judge's `JudgeDecisionModel` and an arbiter's `ArbiterDecisionModel`, its answers typed from the catalog, all
features in one call (no cap, no chunking). A feature's version is a content hash of its id, kind, instructions and criteria (not its
group or tags); the set's hash of its members is part of a workflow's prompt version (`@Workflow({ features })`), each answer is kept
with its feature's version in the cost line of the decision's call in the execution record (`UsageRecord.features`), and a VCR
cassette is stale per feature (`CassetteChange.Feature`; `agboss gate check` finds it too). `agboss features diff <ref> [--json]` lists
the features added, removed and changed against a git ref, read from the source as data; `agboss check` reports a `defineFeatures` call
that is not literal data as `[feature-set.not-literal]`. Wiki: [Decision feature sets](Decision-feature-sets).
