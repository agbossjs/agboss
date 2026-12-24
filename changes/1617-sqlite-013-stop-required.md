---
section: Changed
issue: 1617
---

**From 0.1.3 to 0.1.4: stop, migrate, start** (#1617, #1614, #1613, ADR-0044): stop every 0.1.3 instance, run `agboss db migrate`, start 0.1.4. No
rolling update: 0.1.3 does not know the root queue and the execution streams, so an erasure it ran beside 0.1.4 would leave their rows.
On SQLite the first start still migrates the file by itself. It now waits for live leases of the old version to run out (one to ten
minutes at most, with the warning `AGBOSS_SQLITE_LEASE_WAIT`), so a killed process needs nothing from you. If a lease is still live
after the wait, the start is refused (`StoreError.LiveLeases`) and the file stays as it was. An idle 0.1.3 process that has the file open
holds no lease and is not detected: stop it first. `agboss db migrate` now works on a SQLite file, and `--online-only` refuses this step
(exit 6). `agboss db status` no longer counts leases that ran out on SQLite. A storage driver whose `stop-required` step has a
`minReaderVersion` below its own version is refused (`ConfigError.Option`).
