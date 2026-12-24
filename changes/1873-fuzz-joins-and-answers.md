---
section: Fixed
issue: 1873
---

**`fuzzWorkflowPaths` and `agboss test --fuzz` hold on three more kinds of correct workflow** (#1873).

- The `.onError` of a join that a start launches is covered: a branch of it was never made to fail.
- So is the one of a fixed `.inParallel([a, b])` of two branches: the failing branch was always the third.
- An agent whose answer holds a `FileDto` hands back a file it was shown, by its number (`AnswerFiles.SeenInVisit`). The generated answer held a descriptor, and
  the run ended with `step.agent.invalid-answer`, under `--chaos` with no test too.
