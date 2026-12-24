import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { BuildStore, SnapshotRegistration, StoredSnapshot } from "./build-types.js";
import { SnapshotRow, inTransaction } from "./builds-rows.js";

/** The snapshots of a SQLite build store: saved once by their hash, read, and swept once nothing names them. */

const snapshotOf = (row: z.infer<typeof SnapshotRow>): StoredSnapshot => ({
  snapshotHash: row.snapshot_hash,
  snapshotFormatVersion: row.snapshot_format_version,
  payload: row.payload_json,
});

/** The snapshot saved, unless its hash is there. */
export function savedSnapshot(db: DatabaseSync, snapshot: SnapshotRegistration, at: string): void {
  db.prepare("INSERT OR IGNORE INTO agboss_snapshots VALUES (?, ?, ?, ?, ?)").run(
    snapshot.application,
    snapshot.snapshotHash,
    snapshot.snapshotFormatVersion,
    snapshot.payload,
    at,
  );
}

/**
 * The snapshots the queued work beside the build store names: the hash of every root and child that waits in its queue or is
 * claimed. Read inside the sweep's transaction. A build that never met the snapshot reads it to tell whether it may claim the row.
 */
export type QueuedSnapshots = () => readonly string[];

/** Snapshots by hash, and the sweep that removes those nothing names. */
export function snapshotMethods(
  db: DatabaseSync,
  queued: QueuedSnapshots,
): Pick<BuildStore, "findSnapshot" | "listSnapshots" | "sweepSnapshots"> {
  return {
    findSnapshot: (application, hash) => {
      const row = db
        .prepare("SELECT * FROM agboss_snapshots WHERE application_name = ? AND snapshot_hash = ?")
        .get(application, hash);
      return Promise.resolve(row === undefined ? undefined : snapshotOf(SnapshotRow.parse(row)));
    },
    listSnapshots: (application) =>
      Promise.resolve(
        db
          .prepare(
            "SELECT * FROM agboss_snapshots WHERE application_name = ? ORDER BY snapshot_hash",
          )
          .all(application)
          .map((row) => snapshotOf(SnapshotRow.parse(row))),
      ),
    sweepSnapshots: (application, since) =>
      Promise.resolve(
        inTransaction(db, () =>
          Number(
            db
              .prepare(
                `DELETE FROM agboss_snapshots WHERE application_name = ?
               AND snapshot_hash NOT IN (SELECT snapshot_hash FROM agboss_build_instances WHERE application_name = ? AND beat_at >= ?)
               AND snapshot_hash NOT IN (SELECT b.latest_snapshot_hash FROM agboss_execution_builds b JOIN terns t
                 ON t.tenant_id = b.tenant_id AND t.run_id = b.root_execution_id
                 WHERE b.application_name = ? AND t.status IN ('paused', 'running'))
               AND snapshot_hash NOT IN (SELECT value FROM json_each(?))`,
              )
              // plain `?`, each bound in order: a numbered `?1` reused is out of range on Node 22.16 (the engines floor)
              .run(application, application, since, application, JSON.stringify(queued())).changes,
          ),
        ),
      ),
  };
}
