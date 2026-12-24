---
section: Fixed
issue: 1571
---

**A free-text reply answers the ask for a missing input** (#1571): a reply to `HoldMissingInputTask` was always refused,
because the built-in task names no interpreter. It is now read without a model first: a JSON object keyed by the missing
fields, or, when one input with one plain field is missing, the text itself as that field's value — for a `@Text()` that takes any words, the
line `field: value`, so that a question in the thread is never taken for the answer. A misspelt or doubled key is not understood. The hold policy's
`ask` takes a `channelInterpreter` for anything else, and a reply nobody can read is `PauseError.UninterpretableReply` with the
new `expected` ("a plain value: <whole number>", "a line: note: <text>"), never `ChannelInterpreterMissing`; the pause stays pending. The ask tells
its card the same: `HoldMissingInputAskDto.expectedReply` and `HoldMissingInputFieldDto.description`. `agboss describe`
prints the interpreter. No migration.
