---
section: Changed
issue: 1609
---

**A pull request's CI runs the light set** (#1609): static, the unit shards, packages, packed-project, a2a-tck, changelog fragments and `check`. `engines-floor`, the faults shards and the merged coverage run on push to main, nightly and on demand. A new push to a pull request cancels the run of its older commit.
