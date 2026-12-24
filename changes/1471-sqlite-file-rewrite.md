---
section: Fixed
issue: 1471
---

**After an erasure on SQLite no byte of the database file holds what was erased** (#1471). Pieces of it could stay in the unused space of
the file, where no query finds them. An erasure now rewrites the file before it answers `completed`: about 0.6 s per 100 MB on a fast SSD,
and nobody else writes to the file meanwhile. Each request costs one rewrite, however many stores live in the file. When it could not be made,
the next retention sweep makes up for it.

- `SqliteDriver({ maxErasureRewrite })` is the largest file that is rewritten, 256 MB by default, `0` for never. An erasure on a larger file, on
  a full disk, or while another process holds the file ends as `completed-with-residue`; its notice names the file and what to run.
- **After the upgrade** the first retention sweep rewrites a file of up to the limit once, for the erasures of earlier versions. Run `VACUUM` and
  then `PRAGMA wal_checkpoint(TRUNCATE)` on a larger one.
- **For a store author**: `StorageScrub` has an optional `rewriteProblem`, the reason why a file was not rewritten.
  `scrubStorage` is called with `{ erasure }` before a request completes: rewrite the file once for that object, also when the erasure found no row.
