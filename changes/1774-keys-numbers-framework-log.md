---
section: Security
issue: 1774
---

**Keys, sensitive numbers and the framework's own log lines** (#1774, spec answers of 2026-12-24):

- **Breaking:** a key of an object that a PII policy finds a value in refuses the model call or the tool call with `PiiError.Refused`,
  whatever the rule does; before, the key went as it was. The refusal names the policy, never the key. The names a DTO or a schema
  declares are not searched. Migration: keep such values in fields, not in the names of fields; a thread whose past tool call has such a key is
  refused at its next model call.
- A `sensitive` field that holds a number or a `bigint` is hidden in events, spans, records, history, log lines and requests to a model.
  No detector reads numbers: store cards, identity numbers and phones as strings, or mark the numeric field `sensitive`.
- A line the framework writes to the log waits for a detector that answers later, in the order of the lines and within the detector's
  `timeout`, instead of being replaced by `<masked: the PII mask failed>` at once. After a timeout the detector is not asked for a while (one
  timeout, doubling up to a minute), and the lines of that while are the placeholder at once.
- A tool call a policy refuses goes back to the model without its arguments, also when the call does not fit its tool's input or names no
  tool: the model reads the refusal, which names the policy, and writes the call again within the agent's limits. The execution's record keeps
  the arguments.
- An error that a project's detector or refusal text throws is a `PiiError.DetectionFailed` that names the policy, without the error's own
  message and cause: they may quote the text. Migration: catch `PiiError.DetectionFailed`, and log the detector's errors in the detector.
- In a text that is not JSON as a whole, a `sensitive` field is hidden to the end of its value: a text with escaped quotes, a list, an
  object, a boolean. An instance of a DTO that marks nothing keeps its fields, though another DTO marks fields of the same names.
- A stream whose detector declares `maxMatchLength` asks it at most eleven times for one look, and looks less often while no place to
  cut is proven.
- A worker that skips roots whose codec it has no decoder for tells their number again when it has at least doubled. An application with
  workflows tells on its log how many strings its mask gave up on (`pii.mask-failed`).
