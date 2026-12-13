---
section: Fixed
issue: 1576
---

**`SqliteFtsRagSource` waits for another process's lock when it opens its index** (#1576): its reader
connection ran the FTS5 probe and the schema check with no busy timeout, so a first retrieval (or
`index`, `fingerprint`, a scope's erasure) while another process — another worker of the same test run,
another instance — was writing the index file failed at once with "database is locked". The open now
waits for the lock on the event loop, as the index's writer already did (up to the lock deadline, then
`StoreError.LockTimeout`), one open per source however many calls wait for it. No migration.
