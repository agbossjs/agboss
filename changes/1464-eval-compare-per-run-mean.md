---
section: Fixed
issue: 1464
---

**A stability run is no longer a Pareto regression against a fast-gate baseline of the same code** (#1464, #866, decision 137): `eval.pareto-regressed` compared the sums of the cases' per-run means of cost, tokens and latency multiplied by the runs each side executed, so `k = 3` against `k = 1` read as +200 % on identical code. They are now the mean of one executed run over the cases both runs have (as the retry rate already was); a real increase of what one run costs still regresses. `agboss eval run --baseline` also warns, without failing, when the baseline was measured in another mode than the run (`fast-gate` against `stability`) and compares anyway.
