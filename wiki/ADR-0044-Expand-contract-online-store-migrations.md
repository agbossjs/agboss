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
  - `MigrationSafety.OnlineSafe` (expand): adds a table, a nullable or defaulted column, an index. The previous build (N-1)
    keeps every guarantee P1–P9 on the executions it touches while the step is applied and after, because it neither
    writes nor reads what the step added, and the build sequence (#1465, R11) keeps it from claiming, resuming or recovering
    what N started.
  - `MigrationSafety.StopRequired` (contract): drops or renames a column, tightens a constraint, or changes a shared fence
    (`agboss_tree_fences`). A step that is not annotated is `StopRequired` (fail-closed).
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
  by a later `OnlineSafe` step opens it as it is and writes no stamp; a file whose number is above its own is refused as
  before. The `109 → 110` step ends the migration of every older file the build migrates (`107`, `108`, `109`). Builds
  before `110` never read the column, so they refuse a `110` file: the guarantee starts at `110`.
- **`liveInstances`** counts every live instance except the migrator itself, not only older builds: a `StopRequired` step
  must not run while any build is live. SQLite is one process's file and reports `0`.

## Consequences

- A rolling update across an `OnlineSafe` release needs no downtime and a rollback to N-1 needs no restore, for builds from
  `0.1.4`. An upgrade across a `StopRequired` step is unchanged from ADR-0034: stop, migrate, start.
- `agboss db status` and `agboss db check` read the report, so they say what a database needs before the roll.
- The satellite stores (#1628) classify their steps and implement `inspectSchema`; a store that does not is migrated
  as before, and every step it has is `StopRequired`.
- The refusal is one error with a reason, `MigrationRefusedError`, not one `StoreError` variant per cause.
