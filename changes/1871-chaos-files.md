---
section: Fixed
issue: 1871
---

**`agboss test --chaos` on a workflow with no test gives an agent the files it takes** (#1871): a generated `FileDto` had any media type, so a correct workflow
whose agent takes PDFs failed with `step.model-file-limit`. The types, the size and the count are now the ones `--fuzz` uses, and the built-in redactor and
transcriber answer with no model. An agent that takes no file the run can make still ends it with that refusal.
