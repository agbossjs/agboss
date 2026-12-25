---
section: Fixed
issue: 1872
---

A model call that a judge, an arbiter, a guardrail or a router in code left under way when it ran past its `timeout` is counted once (#1872). Before, the step failed at once and the call was in no record, and what its provider billed for a judge's or an arbiter's late answer was in no ledger either, so budgets did not see it. Now the step's spend holds the call as one of unknown cost (`CostSource.Unknown`, `spend.unknownCalls`) with its caller and model, and an answer that comes later adds its cost to the budgets' ledger. The step still does not wait. `agboss finops` tells such a call from a lost pass.
