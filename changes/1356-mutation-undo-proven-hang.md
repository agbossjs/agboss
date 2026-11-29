---
section: Changed
issue: 1356
---

**The undo mutation shard names its one hang** (#1356, #1367): the mutant that makes every place of the tree's undo
order share the key `undefined` never ends (the claim loop of `claimedSequence` asks for a place that is never free), so
it is listed in `scripts/stryker-proven-hangs.json` with the proof, and the shard's 100 % score no longer fails the
timeout check. No change of behaviour in `src`. No migration.
