---
section: Fixed
issue: 1625
---

**`agboss inspect` filters by `--workflow` before disambiguating and deduplicates cassettes** (#1625): `--workflow`
now narrows matching components before single-target lookup so duplicate names across workflows no longer fail with
`target.ambiguous`, and the unknown-target hint reads `Did you mean "<name>"?`. Cassette staleness matches
`component` instead of the stale message text, workflow slices list shared cassettes once with combined interaction
counts, and `bounds` drops the always-absent `timeout` field. No migration.
