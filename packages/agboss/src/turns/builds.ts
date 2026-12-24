import { forgetting } from "./builds-forget.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildDrift, BuildRegistration, BuildStore, LiveBuild } from "./build-types.js";
import { buildExecutionMethods } from "./builds-executions.js";
import { BuildRow, buildOf, inTransaction, refOf } from "./builds-rows.js";
import { savedSnapshot, type QueuedSnapshots } from "./builds-snapshots.js";
import type { ErasedWriteGuard } from "./types.js";

const ListedRow = BuildRow.extend({ registered_at: z.string() });

/** The tables of the build store (turn migration 2): snapshots once per hash, builds with their rank, liveness, and each root's identity. */
export const BUILD_TABLES = `
  CREATE TABLE IF NOT EXISTS agboss_snapshots (application_name TEXT NOT NULL, snapshot_hash TEXT NOT NULL,
    snapshot_format_version INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (application_name, snapshot_hash));
  CREATE TABLE IF NOT EXISTS agboss_builds (application_name TEXT NOT NULL, build_id TEXT NOT NULL,
    snapshot_hash TEXT NOT NULL, build_sequence INTEGER NOT NULL, snapshot_format_version INTEGER NOT NULL,
    registered_at TEXT NOT NULL, workflow_configs TEXT NOT NULL, PRIMARY KEY (application_name, build_id),
    UNIQUE (application_name, build_sequence));
  CREATE TABLE IF NOT EXISTS agboss_build_instances (application_name TEXT NOT NULL, instance_id TEXT NOT NULL,
    build_id TEXT NOT NULL, snapshot_hash TEXT NOT NULL, beat_at INTEGER NOT NULL,
    PRIMARY KEY (application_name, instance_id));
  CREATE TABLE IF NOT EXISTS agboss_execution_builds (tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
    application_name TEXT NOT NULL, started_build_id TEXT NOT NULL, started_snapshot_hash TEXT NOT NULL,
    started_build_sequence INTEGER NOT NULL, latest_build_id TEXT NOT NULL, latest_snapshot_hash TEXT NOT NULL,
    latest_build_sequence INTEGER NOT NULL, unattested_reason TEXT,
    PRIMARY KEY (tenant_id, root_execution_id));
  CREATE INDEX IF NOT EXISTS agboss_execution_builds_latest
    ON agboss_execution_builds (application_name, latest_snapshot_hash, latest_build_sequence);`;

const maxSequence = (db: DatabaseSync, application: string): number =>
  z
    .object({ top: z.number() })
    .parse(
      db
        .prepare(
          "SELECT COALESCE(MAX(build_sequence), 0) AS top FROM agboss_builds WHERE application_name = ?",
        )
        .get(application),
    ).top;

/**
 * The workflows of a registration whose version another build of the application registered with another config hash
 * (#1465: what `agboss_config_versions` answered in 0.1.1, now read from the builds' own `workflow_configs`).
 */
function driftOf(db: DatabaseSync, registration: BuildRegistration): readonly BuildDrift[] {
  const other = db.prepare(
    `SELECT 1 FROM agboss_builds b, json_each(b.workflow_configs) AS w
     WHERE b.application_name = ? AND b.build_id <> ? AND w.key = ?
       AND json_extract(w.value, '$.version') = ? AND json_extract(w.value, '$.configHash') <> ? LIMIT 1`,
  );
  return Object.entries(registration.workflowConfigs)
    .filter(
      ([workflow, config]) =>
        other.get(
          registration.application,
          registration.buildId,
          workflow,
          config.version,
          config.configHash,
        ) !== undefined,
    )
    .map(([workflow, config]) => ({ workflow, ...config }));
}

/** The snapshot, the build and its rank; the same build registered again keeps its rank. */
function registrations(
  db: DatabaseSync,
  now: () => Date,
): Pick<BuildStore, "registerBuild" | "ensureSnapshot" | "activateBuild"> {
  return {
    // one statement that writes: it runs before a sweep's transaction or after it, never within
    ensureSnapshot: (snapshot) =>
      new Promise((resolve) => {
        inTransaction(db, () => {
          savedSnapshot(db, snapshot, now().toISOString());
        });
        resolve();
      }),
    registerBuild: (registration) =>
      Promise.resolve(
        inTransaction(db, () => {
          const at = now().toISOString();
          savedSnapshot(db, registration, at);
          const known = buildOf(db, registration.application, registration.buildId);
          if (known !== undefined)
            return { ...known, isNew: false, drift: driftOf(db, registration) };
          const buildSequence = maxSequence(db, registration.application) + 1;
          db.prepare("INSERT INTO agboss_builds VALUES (?, ?, ?, ?, ?, ?, ?)").run(
            registration.application,
            registration.buildId,
            registration.snapshotHash,
            buildSequence,
            registration.snapshotFormatVersion,
            at,
            JSON.stringify(registration.workflowConfigs),
          );
          return {
            buildId: registration.buildId,
            snapshotHash: registration.snapshotHash,
            buildSequence,
            isNew: true,
            drift: driftOf(db, registration),
          };
        }),
      ),
    activateBuild: (application, buildId) =>
      Promise.resolve(
        inTransaction(db, () => {
          db.prepare(
            "UPDATE agboss_builds SET build_sequence = ? WHERE application_name = ? AND build_id = ?",
          ).run(maxSequence(db, application) + 1, application, buildId);
          return buildOf(db, application, buildId);
        }),
      ),
  };
}

/** The ranks: one build's, and every build's by rank. */
function ranks(db: DatabaseSync): Pick<BuildStore, "buildSequenceOf" | "listBuilds"> {
  return {
    buildSequenceOf: (application, buildId) =>
      Promise.resolve(buildOf(db, application, buildId)?.buildSequence),
    listBuilds: (application) =>
      Promise.resolve(
        db
          .prepare(
            "SELECT build_id, snapshot_hash, build_sequence, registered_at FROM agboss_builds WHERE application_name = ? ORDER BY build_sequence",
          )
          .all(application)
          .map((row) => {
            const listed = ListedRow.parse(row);
            return { ...refOf(listed), registeredAt: Date.parse(listed.registered_at) };
          }),
      ),
  };
}

const LIVE = `SELECT b.build_id, b.snapshot_hash, b.build_sequence, COUNT(*) AS instances
  FROM agboss_build_instances i JOIN agboss_builds b
    ON b.application_name = i.application_name AND b.build_id = i.build_id
  WHERE i.application_name = ? AND i.beat_at >= ? AND i.is_worker = 1
  GROUP BY b.build_id, b.snapshot_hash, b.build_sequence ORDER BY b.build_sequence`;

/** The liveness rows: an instance's beat, and the builds alive since an instant. */
function liveness(
  db: DatabaseSync,
): Pick<BuildStore, "heartbeatBuild" | "liveBuilds" | "retireInstance"> {
  return {
    retireInstance: (application, instanceId) => {
      db.prepare(
        "DELETE FROM agboss_build_instances WHERE application_name = ? AND instance_id = ?",
      ).run(application, instanceId);
      return Promise.resolve();
    },
    heartbeatBuild: (beat) =>
      Promise.resolve(
        inTransaction(db, () => {
          const own = buildOf(db, beat.application, beat.buildId);
          if (own === undefined) throw new Error("a build beats only after it registered");
          db.prepare(
            "INSERT OR REPLACE INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker) VALUES (?, ?, ?, ?, ?, ?)",
          ).run(
            beat.application,
            beat.instanceId,
            beat.buildId,
            beat.snapshotHash,
            beat.at,
            beat.isWorker === false ? 0 : 1,
          );
          return own.buildSequence;
        }),
      ),
    liveBuilds: (application, since) =>
      Promise.resolve(
        db
          .prepare(LIVE)
          .all(application, since)
          .map((row): LiveBuild => ({
            ...refOf(BuildRow.parse(row)),
            instances: z.object({ instances: z.number() }).parse(row).instances,
          })),
      ),
  };
}

/** The build store on a Turn database. */
export function buildMethods(
  db: DatabaseSync,
  now: () => Date,
  queued: QueuedSnapshots,
  refuseErased: ErasedWriteGuard,
): BuildStore {
  return {
    ...registrations(db, now),
    ...ranks(db),
    ...liveness(db),
    ...buildExecutionMethods(db, queued, refuseErased),
    ...forgetting(db),
  };
}
