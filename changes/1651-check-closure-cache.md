---
section: Changed
issue: 1651
---

**`agboss check` is much faster on a project with many files** (#1651): module resolutions, imports and the code each
component reaches are computed once per run instead of once per component. The analysis of a project of 254 files went from
19.7 s to 1.5 s. The findings, their order and the digests are the same, and nothing is cached on disk. No migration.
