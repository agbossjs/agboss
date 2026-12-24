---
section: Changed
issue: 1617
---

**From 0.1.3 to 0.1.4: stop, migrate, start** (#1617, #1614, #1613, ADR-0044): stop every 0.1.3 instance, run `agboss db migrate`, start 0.1.4. No
rolling update: 0.1.3 does not know the root queue and the execution streams, so an erasure it ran beside 0.1.4 would leave their rows.
On SQLite the first start still migrates the file by itself. It now waits for live leases of the old version to run out (a minute at
most, with the warning `AGBOSS_SQLITE_LEASE_WAIT`), so a killed process normally needs nothing from you. The start is refused
(`StoreError.LiveLeases`), and the file stays as it was, when an old process takes or renews a lease meanwhile, or when a lease does not
run out: with `@ClusterStorage` beside SQLite, or after the clock was set back. Then make sure that no 0.1.3 process runs, and run
`agboss db migrate --allow-live-leases` once. A 0.1.3 process that holds no lease at that moment is not detected: stop every one first. `agboss db migrate` now works on a SQLite file, and `--online-only` refuses this step
(exit 6). `agboss db status` no longer counts leases that ran out on SQLite. When a migration was killed half way, it reports the step
`finish-interrupted-migration` instead of `current`; `agboss db migrate`, which now also brings the Turn tables up to date, finishes it, and so does the next start (the Turn tables only in an application that keeps turns). A storage driver whose `stop-required` step has a
`minReaderVersion` below its own version is refused (`ConfigError.Option`).
