---
section: Added
issue: 899
---

**`verifyRedaction`: an opt-in second look at a redacted image** (#899): with `verifyRedaction: true` (`ModelFiles.of`, `defaults.files`) the built-in image redactor asks its model the same question about the painted copy, and a copy in which it still finds personal data fails the step with `StepError.FileMaskingFailed` instead of reaching the model. It costs two `files:redactor` calls per file (default `false`: one). No migration.
