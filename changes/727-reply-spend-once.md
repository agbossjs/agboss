---
section: Fixed
issue: 727
---

**What reading a free-text reply cost is in the budgets' ledger once** (#727, #267): a reply to a pause of a child workflow that runs in its parent's process (the default placement) was added to the ledger again when the child paused once more — and once more again below a child on another instance —, so application and tenant budgets ran out before their limit was spent. `spend` of the run was right, and no budget was ever exceeded by it. The reply's spend is now marked with its ledger entry as it is made, as every other model call's is. Counters that already hold a double entry keep it until their period ends.
