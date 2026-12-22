---
section: Added
issue: 1703
---

**A step's record keeps each decision over a feature set; a workflow declares its sets; eval baselines go stale per feature** (#1703):
`ExecutionStepRecord.decisions` lists, in call order, one entry per `decide({ features })` of the visit — `{ set, setHash, model,
answers: { [id]: { hash, answer } } }` — so a step that asks the same feature twice keeps both answers; it lives in the step's blob
(no store or contract change), and cost lines stay money only. `defineFeatures({ name })` names a set for it (not part of any
version). A `decide({ features })` over a set the workflow does not list in `@Workflow({ features })` fails closed before any request
(`[feature-set.not-declared]`; every workflow, a child too, declares its own sets) and `agboss check` reports it when the set can be
followed in the source to its constant. A baseline records the version of each feature defined when it was measured: a changed or
removed feature makes the suite affected (`eval run --affected`, `eval status`) naming it; a baseline made before this says
"feature staleness unknown" once in `eval status` and fails nothing.
