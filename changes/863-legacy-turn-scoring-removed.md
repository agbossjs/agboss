---
section: Breaking
issue: 863
---

**The turn-by-turn scorer, golden sets and profile comparison are gone** (#863, spec decision 24, clean slate): `agboss eval score`, `agboss replay`, `agboss golden add` and `agboss compare` are unknown commands (`usage.unknown-command`, exit 2), and `@agboss/core` no longer exports `compareProfiles`, `CompareProfilesOptions`, `ProfileComparison`, `ProfileReport` and `PairwiseResult` (nor the internals behind them: `evaluate`, `replay`, `goldenFromRecent`, `compareProfilesWith`, `formatComparison`). **Migration:** judge quality with an `@EvalSuite` and its signed baseline (`agboss eval run`); turn real traffic into draft cases with `agboss eval mine-traces --promote-drafts` (a person signs them); compare configurations by running the suite under each profile — `agboss eval run --profile <name>` or `compareEvalSuite(App, Suite, { variants })` from `@agboss/core/eval`. The stores' turn-scoring methods (`saveScore`, `meanScore`, `summary`, `unscored`, `byVersion`, `recentOriginals`, `VersionScore`) stay until the store contracts are cleaned up (#1043).
