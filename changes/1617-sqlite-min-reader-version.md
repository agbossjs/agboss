---
section: Added
issue: 1617
---

**An N-1 build reads a SQLite file an online-safe step migrated** (#1617, ADR-0044, supersedes ADR-0034): `agboss_schema` keeps
`min_reader_version` beside the version (from stamp `110` on; 0.1.4 ships `119` with `119`: #1689, #1843, #1616, #1664, #1665, #1621 and #1341); a build opening a file above its own version
opens it as it is when the file's `min_reader_version` is at most its own, and refuses it with `StoreError.SchemaTooNew`
otherwise. `StorageSchemaReport.minReaderVersion` says it, and `agboss db status` reports such a file as `current`. A file of
0.1.2 or 0.1.3 is `stop-required` before 0.1.4 opens it: those builds refuse it afterwards.
