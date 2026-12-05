---
section: Added
issue: 862
---

**`given.seed` — the initial world of a Sandbox node run** (#862, decision 88): a node case's `given` takes `seed`, plain serializable data (`{ orders: [{ id: "ORD-8841", status: "paid" }] }`) that the suite's `beforeAttempt` receives as `attempt.seed` (`EvalAttempt.seed`) to fill the sandbox services with, before each run of the case. It is part of the case's surface hash and fits YAML / JSONL; ids a run makes derive from `(case, attempt)`, with no PRNG of their own. A seed outside `ToolEvalMode.Sandbox` is `[eval.tool-eval-mode-options]`.
