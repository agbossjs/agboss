---
section: Fixed
issue: 1843
---

**A declared price is checked and booked on every path of a call** (#1843). A call with `costPerCall` in a branch of `inParallel` or `forEachItem`
passed the budgets unchecked. A call sent again after a certain failure was not checked either, and kept the price and the counters of its first
attempt; it now reserves the price it declares now, and with no room nothing is sent. A paid call found again (its result replayed) was counted twice
until the ledger answered, and could exhaust a budget by itself. A business key paid again after its first record's `ttl` was over was charged by the other system and never booked;
each record now has a ledger entry of its own. A ledger that failed while a tree was being recovered left the tree's lease held for
as long as the instance lived; the lease is now given back and the next look takes the tree again. A call that ended before the entries the ledger
keeps no longer stops its tree from recovering: the log says `cost-ledger.booking-expired`. **For store authors:** the claim of
`OutboundCallRepository.markPending` may carry `cost`: written over the recorded one; `null` removes it; left out, that one stays.
`outboundCallContract` has a case for it.
