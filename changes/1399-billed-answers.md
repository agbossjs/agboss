---
section: Fixed
issue: 1399
---

**A call its provider answered is recorded once, whatever becomes of the answer** (#1399, review 0.1.4). Recorded now,
by the usage reported, else by an estimate:

- a chat answer that is not streamed and cannot be used — cut inside a tool call's arguments, of another shape, no JSON,
  a body that breaks off or stalls after its 2xx — on every chat driver;
- a provider of a fallback chain that was billed and then failed, under its own name, also when no other answers;
- a decision answered with no JSON (now `model.decision.invalid-response`), or whose body breaks off;
- an answer no price can be found for: its tokens, unpriced (agent, judge, arbiter, launch decision, PII detection,
  compaction, transcription, reply interpreter), while the call still fails with `ConfigError.ModelCost`;
- an attempt that was billed and that the retry policy made again, as a record of its own (chat, decision, embedding);
- the PII detections of a text whose later detection fails, and the masking of a reply whose reading fails;
- a free-text reply's reading that fails, and a provider billed before a fallback read it: also in the tree's budgets.

An estimate is recorded as one: `CostSource.Estimated` (`"estimated"`), at the model's price. Before, it looked like
reported usage. A 2xx that is an HTML page (a proxy, a login wall) fails the call and is not charged. The one-hour
cache writes of a fallback are priced by its `cacheWrite1hPerMillion`.

A decision's `models.spend` and `models.tokens` now carry the `model` label of its `models.calls`: the model asked, not
the dated name the answer reports, which the ledger keeps. No migration.
