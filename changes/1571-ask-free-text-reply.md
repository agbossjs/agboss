---
section: Fixed
issue: 1571
---

**A free-text reply answers the ask for a missing input** (#1571): a reply to `HoldMissingInputTask` was always refused,
because the built-in task names no interpreter. It is now read without a model first: a JSON object keyed by the missing
fields, or, when one input with one plain field is missing, the whole text as that field's value. A value that
may be somebody's word — a text, a URL, a country, currency or media type — is the line `field: value`; without it only an
`http(s)` address, or one word with a digit that the field's `pattern` covers whole, is taken, so that a question or a refusal that
names an order is never recorded as the order. A misspelt or doubled key is not understood. The hold policy's
`ask` takes a `channelInterpreter` for anything else, and a reply nobody can read is `PauseError.UninterpretableReply` with the
new `expected` ("a plain value: <whole number>", "a line: note: <text>"), never `ChannelInterpreterMissing`; the pause stays pending. The ask tells
its card the same: `HoldMissingInputAskDto.expectedReply` and `HoldMissingInputFieldDto.description`. `agboss describe`
prints the interpreter. No migration.
A `field: value` reply that names the field twice or repeats the card's placeholder, and a decimal string such as `"1.000"` in a
JSON reply, are asked again.
