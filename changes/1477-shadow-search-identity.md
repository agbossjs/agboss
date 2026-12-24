---
section: Fixed
issue: 1477
---

**`agboss eval shadow-replay` no longer answers a candidate's search with the passages of another one** (#1477): 0.1.3 looked a
kept search of a `@Rag` up by its name and its query. A candidate that changed the knowledge base's `topK` or scope was given
the passages production found, so its replay could be `matched` on passages it would not find: a wrong verdict. No passage
reached anybody who did not hold the record already. A kept search now says what it asked, `RagCallRecord.search`: `topK` as
resolved, the scope, and a digest of the filter and of a `RagScope.Custom` source's id — under the application's `piiSecret`,
bound to the tenant, never the values themselves. Without that key, or under a rotated one, such a search answers none. A replay compares all of it, and another search is `diverged-boundary`. So is every search of a record that does not say it:
**executions kept by 0.1.3 that searched a knowledge base for their agent's context are `diverged-boundary` now; replay ones
kept by this version.** Two more boundaries read what they dropped: a call to an `@A2AAgent` is compared by the conversation it
named (`contextId`, new on `A2ACallRecord`) too, and a hybrid `@Rag`'s `retrieveArms` answers from the kept search, where it ran
the candidate's own source. `RagScope` is exported from
`@agboss/core/stores` too. No table changes and no migration.
