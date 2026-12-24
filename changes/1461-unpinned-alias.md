---
section: Added
issue: 1461
---

**The gate refuses a model named by an alias** (#1461): `agboss gate check` and `gate run` on `protected` and `release`
fail with `[model.unpinned-alias]` (exit 7, `failedStage: "models"`) when a model slot of a profile they ship, or a hop
of its fallback chain, has no date, version or digest in its name and no `modelSnapshot`. Other triggers, and a project
with no `gates.yaml`, only warn. `models: { allowUnpinnedAliases: [{ model, reason }] }` in `gates.yaml` was accepted and did
nothing; it now allows the model it names. An empty name or reason is `gates.invalid`,
in `supplyChain: { allowUnverifiedPackages }` too.
