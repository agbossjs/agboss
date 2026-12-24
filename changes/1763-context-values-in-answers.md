---
section: Fixed
issue: 1763
---

**A value that a context field marks `sensitive` is hidden also when a tool's answer or a file's name brings it back**
(#1763): in what the model reads, in the checkpoint, in traces, in observers' events and in what a compaction reads.
Nothing has to be changed in an application. When an execution's values cannot be known because its checkpoint no longer
opens, its events and the error in its history record are told without their texts. A token of `tokenize()` has 16 hex
digits instead of 6, so two calls at once never give two values one token.
