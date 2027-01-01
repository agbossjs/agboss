---
section: Breaking
issue: 1609
---

**An agent no longer answers without documents that were never loaded** (#1609): a search of a knowledge base whose
index holds no documents for the scope fails the step with `StepError.RagIndexEmpty` (`step.rag-index-empty`), which
names the knowledge base, whose documents are missing and the `agboss rag index` command. Before, the agent answered
without them and nothing said so. It is never retried and never shown to the model as a tool error; `.onError` may take
it. A query that matches none of the loaded documents still answers nothing.

- Where a scope may have no documents yet, such as a new tenant: `@Rag({ onEmptyIndex: EmptyIndexPolicy.Continue })`.
- A `RagSource` with an `index` implements `isEmpty(options)`, else the application does not assemble
  (`[rag.empty-check-missing]`); `ragSourceContract` proves it. It is asked only after a search that found nothing.
- `testUnit(Rag, { documents })` rejects the same way for a scope that none of the documents belongs to.
