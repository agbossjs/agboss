---
section: Fixed
issue: 899
---

**A tool call whose files were refused keeps the whole refusal in its record** (#899): when a PII block rule or an input
guardrail refused the files of a tool's result, the call's `error` lost its `message` and `lineage` once the record was
stored. It now has both, as every other failed call does, and its text is masked as theirs is.
