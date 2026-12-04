import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildRef, ExecutionBuild } from "./build-types.js";

/** The rows of the build tables as the store reads them, the one write transaction its calls share, and the two reads they all make. */

export const BuildRow = z.object({
  build_id: z.string(),
  snapshot_hash: z.string(),
  build_sequence: z.number(),
});

export const SnapshotRow = z.object({
  snapshot_hash: z.string(),
  snapshot_format_version: z.number(),
  payload_json: z.string(),
});

export const ExecutionRow = z.object({
  application_name: z.string(),
  started_build_id: z.string(),
  started_snapshot_hash: z.string(),
  started_build_sequence: z.number(),
  latest_build_id: z.string(),
  latest_snapshot_hash: z.string(),
  latest_build_sequence: z.number(),
  unattested_reason: z.string().nullable(),
});

export const refOf = (row: z.infer<typeof BuildRow>): BuildRef => ({
  buildId: row.build_id,
  snapshotHash: row.snapshot_hash,
  buildSequence: row.build_sequence,
});

/** Runs `write` in one write transaction (`BEGIN IMMEDIATE`) unless the connection already is in one. */
export function inTransaction<T>(db: DatabaseSync, write: () => T): T {
  const isOpen = (): boolean => db.isTransaction;
  if (isOpen()) return write();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (isOpen()) db.exec("ROLLBACK");
    throw error;
  }
}

/** The build of an application by its id. */
export function buildOf(
  db: DatabaseSync,
  application: string,
  buildId: string,
): BuildRef | undefined {
  const row = db
    .prepare(
      "SELECT build_id, snapshot_hash, build_sequence FROM agboss_builds WHERE application_name = ? AND build_id = ?",
    )
    .get(application, buildId);
  return row === undefined ? undefined : refOf(BuildRow.parse(row));
}

/** What a root's record names of the builds. */
export function executionOf(
  db: DatabaseSync,
  tenantId: string,
  root: string,
): ExecutionBuild | undefined {
  const found = db
    .prepare("SELECT * FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?")
    .get(tenantId, root);
  if (found === undefined) return undefined;
  const row = ExecutionRow.parse(found);
  return {
    application: row.application_name,
    started: {
      buildId: row.started_build_id,
      snapshotHash: row.started_snapshot_hash,
      buildSequence: row.started_build_sequence,
    },
    latest: {
      buildId: row.latest_build_id,
      snapshotHash: row.latest_snapshot_hash,
      buildSequence: row.latest_build_sequence,
    },
    ...(row.unattested_reason === null ? {} : { unattestedReason: row.unattested_reason }),
  };
}
