---
section: Changed
issue: 1617
---

**From 0.1.3 to 0.1.4: stop, migrate, start** (#1617, #1614, #1613, ADR-0044): stop every 0.1.3 instance, run `agboss db migrate`, start 0.1.4. No
rolling update: 0.1.3 does not know the root queue and the execution streams, so an erasure it ran beside 0.1.4 would leave their rows.
On SQLite the first open still migrates the file by itself, but now refuses it (`StoreError.LiveLeases`), unchanged, while a lease in it is
not released. If no 0.1.3 process runs any more (one was killed), run `agboss db migrate --allow-live-leases` once. `agboss db migrate` works
on a SQLite file, and `--online-only` refuses this step (exit 6). A storage driver whose `stop-required` step has a `minReaderVersion` below its
own version is refused (`ConfigError.Option`).
