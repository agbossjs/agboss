---
section: Breaking
issue: 887
---

**An eval case and a test state what a retrieval must show with one contract** (#887, #996, decision 84): `evalCase({ retrieval })` takes `RetrievalExpectation` (`requiredDocIds`, `requiredSources`, `forbiddenDocIds`, `minRecallAtK`, `k`) and is judged by the same pure `evaluateRetrieval` as `expect(run).toMatchRetrieval(…)`. `k` cuts each search of the run to its own top K; `minRecallAtK` is the share of `requiredDocIds` found over the case's searches, and when it is given a missing id alone is no failure, only a share under it. The case hash and the report's `retrieval` carry `k`; `[eval.bad-retrieval]` also refuses a `k` that is no positive integer. Removed public name: `EvalRetrievalExpectations`. Added to `@agboss/core/eval`: the type `RetrievalExpectation` (still exported with `evaluateRetrieval` from `@agboss/core/testing`).
