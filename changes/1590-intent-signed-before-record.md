---
section: Fixed
issue: 1590
---

**The cited intent change must be signed before the record that rewrites an expectation under it** (#1590): `agboss gate check` checked that an intent change was signed at its current content and not retired, but not that it was signed first, so an expectation could be rewritten and the intent signed afterwards to justify it. A rewrite or retirement now needs the earliest valid signature of its intent change in a strictly earlier ledger batch and at a signed time not later than its own (`[eval.intent-after-record]`, exit 7, naming both times and batch numbers; an unreadable timestamp fails closed). `agboss eval approve --intent` and `eval deprecate --intent` refuse before the key is touched when this machine's clock is behind the intent change's signed time, and `agboss explain eval.intent-after-record` says how to fix it. Existing ledgers where the intent was signed first with a monotonic clock pass unchanged.
