---
section: Added
issue: 1689
---

**`{ observability: "summary" }` on a DTO field** (#1689, part 2 of #1661, AC5): a field that is megabytes (`@List(CandleDto, { observability: "summary" })`,
a week of minute bars) is shown by what outlives the run — the execution history (its input, output, scope and action calls, a child's record too), a span, a log line,
an observer event, an operator stream — as `{ $summary: "list" | "text" | "object", itemType, count, bytes, sha256 }`, never as the value. The projection is made on a
copy: the scope a node reads, the checkpoint, the model's input, a stored output, an A2A task and a channel keep the field whole. A field that is also `sensitive` is
masked, not summarised (the hash of a secret is never shown). The live values of a run are projected by their class, with no wiring by the caller.
