---
section: Fixed
issue: 1625
---

**`fuzzWorkflowPaths` and `agboss test --fuzz` give an agent the files it takes** (#1625): a generated `FileDto` had any media type, so a correct workflow whose
agent takes PDFs failed with `step.model-file-limit`.

- The types, the size and the count come from the agent's `files` as they resolve (`ModelFiles.of`, `defaults.files`, the
  `@FilePolicy`); the bytes are what the type says, and the built-in redactor and transcriber answer with no model.
- A file the agent refuses, by its type and by its size, is a case of its own whose expected outcome is the refusal:
  `ExploredFuzzPath.refusedFile` says so. An agent whose model gets such a file is the new violation `fuzz.refused-file-read`.
