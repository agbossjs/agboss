---
section: Added
issue: 1461
---

**The gate refuses a model named by an alias** (#1461): `agboss gate check` and `gate run` fail with
`[model.unpinned-alias]` (exit 7, `failedStage: "models"`) on `protected`, `release` and every trigger with `attest:`, when
the model of an agent, judge, compaction, router, arbiter, reranker or embedding of a profile they ship, or a hop of its
fallback chain, has no date, version or digest in its name and no `modelSnapshot`. An attested profile that does not
assemble fails the same stage. Other triggers, and a project with no `gates.yaml`, only warn.
`models: { allowUnpinnedAliases: [{ model, reason }] }` in `gates.yaml` was accepted and did nothing; it now allows the
model it names. A blank name or reason is `gates.invalid`, a blank reason in
`supplyChain: { allowUnverifiedPackages }` too.
