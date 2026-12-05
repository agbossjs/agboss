---
section: Added
issue: 863
---

**`agboss eval status` lists the judges** (#863, spec decision 142): `judges[]` in `agboss.eval-status` — per model `@Judge`, its suites, its ledger state, its fixtures (`mustPass` / `mustFail` / `adversarial`, and the drafts waiting in `.fixture-drafts.jsonl`), the Judge Gate's verdict in `.agboss/eval-cache/` (`cached` with `recordedAt`, `profile`, `kappa`, `tpr`, `tnr`, `expired` or `missing`), the people's labels of its suites and whether its baselines were measured against it as it is now (`fresh`, `changed`, `pending-rescore`, `missing`). Still `$0` and offline. When only judges changed, the next step is `agboss eval rescore-baseline --suite <name> --save-baseline`. There is no "unmined negative feedback" in the status (it needs the history's database; `agboss eval mine-traces` mines it).
