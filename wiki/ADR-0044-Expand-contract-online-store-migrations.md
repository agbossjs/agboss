# ADR-0044 — Store migrations are expand or contract; an N-1 build reads what an expand adds

- **Status:** Accepted (#1617). Supersedes [ADR-0034](ADR-0034-Schema-upgrades-stop-the-old-version-first).
- **Issue:** #1617 (after #1624, #1465, #1614)

## Context

ADR-0034 made every schema change a stop: stop every old instance, migrate, start the new one. That is right for a
change an old instance cannot survive (the lease's `lease_epoch` became `token`; the cancel fence of ADR-0030 must hold),
and needlessly harsh for a new table or a nullable column that an old instance never reads: a deployment on Kubernetes or
Cloud Run rolls pods one by one, and every release since 0.1.4 adds tables (#1613, #1614, #1615, #1616). Its lease check
also could not see an **idle** old pod, which holds no lease.

## Decision

- **Every step of a store's migration is classified** (`MigrationStepInfo.safety`):
  - `MigrationSafety.OnlineSafe` (expand): adds a table, a nullable or defaulted column, an index, **and the previous build (N-1)
    stays correct beside it**: its erasures complete, its fences hold, it stops and starts again cleanly. That it does not
    fail is not enough. A new table that holds personal data is therefore no expand for a build that does not know it: that
    build's erasure would report `completed` and leave the rows. The previous build
    keeps every guarantee P1–P9 on the executions it touches while the step is applied and after, because it neither
    writes nor reads what the step added, and the build sequence (#1465, R11) keeps it from claiming, resuming or recovering
    what N started. It only adds: an online-safe step never drops, renames or replaces a table, a column, an index or a
    trigger, because the previous build still runs its own `CREATE … IF NOT EXISTS` when it opens the store and would put
    the old one back.
  - `MigrationSafety.StopRequired` (contract): drops or renames a column, tightens a constraint, or changes a shared fence
    (`agboss_tree_fences`), or adds what the previous build would have to know to stay correct (above). A step that is not
    annotated is `StopRequired` (fail-closed).
  - **`minReaderVersion` follows from it.** A `StopRequired` step's is its own version, so an older build refuses the database at its
    next start. Only an `OnlineSafe` step keeps a smaller one. The core refuses a driver's report that says otherwise
    (`ConfigError.Option`) before any step is applied.
- **`agboss db migrate --online-only`** applies a migration whose pending steps are all `OnlineSafe`, whatever leases and
  instances are live (`rollout: "online-safe"` → `"current"`). With a `StopRequired` step pending it is refused before any
  step is applied: `MigrationRefusedError`, `reason: "stop-required"` (`store.migration-refused`). A plain `migrate` with a
  `StopRequired` step is refused while an execution lease is live (`StoreError.LiveLeases`) or while any instance other
  than the migrator is live in `agboss_build_instances` (`MigrationRefusedError`, `reason: "live-instances"`); an idle
  old pod is seen by its heartbeat. `--allow-live-leases` overrides both, on the command line only.
- **A database says the oldest build that may read it.** `StorageSchemaReport.minReaderVersion` is the schema version of the
  oldest build that reads the database as it is. An `OnlineSafe` step stamps its own version and keeps the number; a
  `StopRequired` step raises it to its own version. A build opening a database above its own version reads it when
  `minReaderVersion <=` its own, and refuses it (`StoreError.SchemaTooNew`) when above. A database with no such number
  (a build before it) is read as its own version: no build older than the number knows to read it.
- **SQLite** keeps `(version, min_reader_version)` in `agboss_schema`. This release is the first of them: stamp `110`
  (`OnlineSafe`: the column is the step) with `min_reader_version = 109`. A `0.1.4+` build opening a file stamped above 110
  by a later `OnlineSafe` step opens it and writes no stamp; a file whose number is above its own is refused as
  before. The `109 → 110` step ends the migration of every older file the build migrates (`107`, `108`, `109`), and it
  alone is `OnlineSafe`: a file is `online-safe` only when its stamp is at least the min reader it gets, `109`. The files of
  the released 0.1.2 (`107`) and 0.1.3 (`108`) are `stop-required` — those builds refuse any stamp above their own, so
  neither can be restarted or rolled back to once this build has opened the file. The guarantee starts at `110`. The step
  `110 → 111` (`tree-ends-fence-gc`, #1689) is `StopRequired` and raises the number to `111`: an older build would ignore
  the last token of a collected tree, so every file below `111` is `stop-required` for the release that ships it. A second
  `OnlineSafe` step, stamp `112`, adds what the wake demand reads (#786: a table and a column) and keeps the number.
  `112 → 113` (`outbound-call-settlement`, #1843) is `StopRequired` again and raises the number to `113`: an older build's
  erasure and anonymisation would leave in a call's record who settled it and why.
  `113 → 114` (`fair-queue-claims`, #1616) is `StopRequired` and raises the number to `114`: an older build would claim past
  a tenant's cap and leave a stale wait or charge on the rows it moves.
  `114 → 115` (`reflection-rollups`, #1664) is `StopRequired` too and raises it to `115`: an older build would erase a person and leave the
  samples and the scores of its runs.
  `115 → 116` (`online-experiments`, #1665) is `StopRequired` and raises it to `116`: an older build's erasure would leave the
  sticky pins, which name an owner and a thread.
  `116 → 117` (`effect-undo-marks`, #1621) is `StopRequired` too and raises it to `117`: an older build would answer with an
  effect that was undone, and undo one that another execution relies on.
  `117 → 118` (`live-fork-source`, #1621) is `StopRequired` too and raises it to `118`: an older build would collect a
  source's fence row and erase without following its live forks.
  `118 → 119` (`tree-fences-undos`, #1341) is `StopRequired` too and raises it to `119`, the stamp of 0.1.4: an older build would
  ignore a tree's begun undos and held stop.
- **`liveInstances`** counts every live instance except the migrator itself, not only older builds: a `StopRequired` step
  must not run while any build is live. SQLite is one process's file and reports `0`.

## Consequences

- A rolling update across an `OnlineSafe` release needs no downtime and a rollback to N-1 needs no restore, for builds from
  `0.1.4`: the step from 0.1.3 to 0.1.4 on SQLite is itself a stop. An upgrade across a `StopRequired` step is unchanged from ADR-0034: stop, migrate, start.
- **0.1.3 → 0.1.4 is `stop-required` in every store** (SQLite, PostgreSQL, MySQL, MongoDB): 0.1.3 knows neither the root queue nor the
  execution streams. Stop every 0.1.3 instance, migrate, start 0.1.4. Rolling updates start from 0.1.4. The sweeps of 0.1.4 still
  finish an erasure an older instance left, as a second line of defence.
- **SQLite migrates at its first open, by the same rule (ADR-0034).** Over a file of a build below the min reader, the start of an
  application first looks at the live leases in it. All refusals are `StoreError.LiveLeases`, and the file is left as it was.
  - It waits for them to run out, a minute at most: a lease lasts 30 s, and a killed or stopped process renews none.
  - A lease taken or renewed during the wait proves a running process: refused at once.
  - A lease that does not run out soon is not waited for: one with more time left than a lease lasts (the host's clock was set back), or
    one that mirrors a lease of `@ClusterStorage` and has no end in the file. Refused at once; when it is certain that no older process
    runs, `agboss db migrate --allow-live-leases` migrates the file.
  - The time is the stores' own (`StoreClock`), the host's in production.
  - **Not seen:** an older process that holds no lease when the start looks, idle or between two executions (the blind spot ADR-0034
    names), and one that releases its last lease during the wait without a renewal before it. It is refused only when it opens the
    file again, so stop every one first.
  - **No wait outside an application's start:** `agboss db migrate` and the commands that only open the stores (`agboss executions watch`,
    `agboss executions export`) refuse at once while a lease is live, and the latter migrate the file when none is.
  - **On a test's virtual clock** the wait moves only by `advance`, as every wait does.
- `agboss db status` and `agboss db check` read the report, so they say what a database needs before the roll. On SQLite the stamp is
  written before the tables: when a process is killed between them, they report the step `finish-interrupted-migration`, not
  `current`. `agboss db migrate` does it, and so does the next start (the part of
  the Turn tables only in an application that keeps turns).
- The satellite stores (#1628) classify their steps and implement `inspectSchema`; a store that does not is migrated
  as before, and every step it has is `StopRequired`.
- The refusal is one error with a reason, `MigrationRefusedError`, not one `StoreError` variant per cause.
