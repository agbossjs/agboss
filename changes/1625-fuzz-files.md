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
- Agents behind a router may read one DTO and take different types: each route gets a file its own agent takes.
- With `realComponents` the last two paths of `maxPathsPerWorkflow` are the cases of a refusal, when an agent reads files; there was no place left for them.

**A proof of a workflow with no test keeps what its guardrails, judges, tool interceptors and channels inject** (#1625): their dependencies were taken for
another workflow's, and the call failed as if it were the project's own mistake.

- The connection of a store package that a component reaches through a port, and a store behind a token in `@Workflow({ providers })`, are refused by name.
