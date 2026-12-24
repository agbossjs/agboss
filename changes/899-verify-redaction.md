---
section: Added
issue: 899
---

**`verifyRedaction`: an opt-in second look at a redacted image** (#899): with `verifyRedaction: true` (`ModelFiles.of`, `defaults.files`) the built-in image redactor asks its model about the painted copy, with a prompt of its own: a whole value that was missed, or a readable fragment of one beside a black box, fails the step with `StepError.FileMaskingFailed` instead of reaching the model. It costs two `files:redactor` calls per file (default `false`: one); a kind a block rule refuses stops the file before the second call. No migration.

**Every model call that reads a file is billed, whatever became of its answer** (#899): the spend of a redaction whose answer was unusable or could not be priced (its tokens are counted), of the files of a batch before the one that failed, and of a file a block rule or a guardrail refused was missing from the ledger, and so was what was paid beside such a file (masking a tool's text or an answer, the knowledge searched for the input). Spend is now counted as each call returns, before the answer is read, so the next budget check sees it (an answer's files included), and it stays under `files:redactor` / `files:transcriber` when the step fails instead of moving to the agent. The same file twice in one input is now read by a model once. No migration.

**The image redactor's answer must be one finished list of regions and nothing else** (#899): a list beside a refusal, a second list, another key or an answer that was cut, filtered or stopped for a reason the framework has no word for (Anthropic's `pause_turn`) was read as "nothing to hide". It now fails the step with `StepError.FileMaskingFailed`, with and without `verifyRedaction`. No migration.
