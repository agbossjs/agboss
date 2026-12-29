---
section: Fixed
issue: 1609
---

**A cancelled step run again for its undo books old prices as a replay** (#1609). When a call was settled as carried out after a
cancel, its step runs once more to learn what to undo. A priced call it had completed longer ago than
`retention.costLedgerEntries` made the ledger refuse all that this run spent: the tree's end failed once and was made at the next
look, and what the run spent besides was never booked. An old price is now left out by itself, and the rest is booked.
