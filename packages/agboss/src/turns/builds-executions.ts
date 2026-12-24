import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type {
  BuildStamp,
  BuildStore,
  StampOutcome,
  RestingCount,
  RestingRoot,
  RestingRootPage,
  SnapshotRegistration,
  StoredSnapshot,
  StrandedQuery,
} from "./build-types.js";
import { ExecutionRow, SnapshotRow, executionOf, inTransaction } from "./builds-rows.js";
import type { ErasedWriteGuard } from "./types.js";

/** What the build store keeps of snapshots and of the builds each root execution rests under. */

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
function snapshots(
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

/** The keyset of a page: `["tenant", "root"]` from the page before. */
const KEYSET = z.tuple([z.string(), z.string()]);

const RESTING = `FROM agboss_execution_builds b JOIN terns t
  ON t.tenant_id = b.tenant_id AND t.run_id = b.root_execution_id AND t.status = 'paused'
  WHERE b.application_name = ?`;

/** Which resting executions a build may not be able to continue, and how many rest where. */
function resting(db: DatabaseSync): Pick<BuildStore, "strandedRoots" | "restingCounts"> {
  return {
    strandedRoots: (query) => Promise.resolve(strandedPage(db, query)),
    restingCounts: (application) => Promise.resolve(countsOf(db, application)),
  };
}

/** A resting root as a row of the stranded scan has it. */
function restingRootOf(row: unknown): RestingRoot {
  const key = z.object({ tenant_id: z.string(), root_execution_id: z.string() }).parse(row);
  const latest = ExecutionRow.pick({
    latest_build_id: true,
    latest_snapshot_hash: true,
    latest_build_sequence: true,
  }).parse(row);
  return {
    tenantId: key.tenant_id,
    rootExecutionId: key.root_execution_id,
    latest: {
      buildId: latest.latest_build_id,
      snapshotHash: latest.latest_snapshot_hash,
      buildSequence: latest.latest_build_sequence,
    },
  };
}

/** The page of resting roots on a snapshot no live build has, or above the highest live rank, after the keyset of the page before. */
function strandedPage(db: DatabaseSync, query: StrandedQuery): RestingRootPage {
  const marks = query.liveSnapshotHashes.map(() => "?").join(", ");
  const params: SQLInputValue[] = [
    query.application,
    ...query.liveSnapshotHashes,
    query.highestLiveSequence,
  ];
  const after = query.after === undefined ? undefined : KEYSET.safeParse(JSON.parse(query.after));
  const keyset = after?.success === true ? "AND (b.tenant_id, b.root_execution_id) > (?, ?)" : "";
  if (after?.success === true) params.push(...after.data);
  const rows = db
    .prepare(
      `SELECT b.tenant_id, b.root_execution_id, b.latest_build_id, b.latest_snapshot_hash, b.latest_build_sequence ${RESTING}
       AND (b.latest_snapshot_hash NOT IN (${marks}) OR b.latest_build_sequence > ?) ${keyset}
       ORDER BY b.tenant_id, b.root_execution_id LIMIT ?`,
    )
    .all(...params, query.limit + 1)
    .map(restingRootOf);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined
      ? { next: JSON.stringify([last.tenantId, last.rootExecutionId]) }
      : {}),
  };
}

/** How many executions rest under each snapshot, by status. */
function countsOf(db: DatabaseSync, application: string): readonly RestingCount[] {
  return db
    .prepare(
      `SELECT b.latest_snapshot_hash AS snapshot_hash, t.status AS status, COUNT(*) AS count
       FROM agboss_execution_builds b JOIN terns t ON t.tenant_id = b.tenant_id AND t.run_id = b.root_execution_id
       WHERE b.application_name = ? AND t.status IN ('paused', 'running')
       GROUP BY b.latest_snapshot_hash, t.status ORDER BY b.latest_snapshot_hash, t.status`,
    )
    .all(application)
    .map((row): RestingCount => {
      const parsed = z
        .object({
          snapshot_hash: z.string(),
          status: z.enum(["paused", "running"]),
          count: z.number(),
        })
        .parse(row);
      return { snapshotHash: parsed.snapshot_hash, status: parsed.status, count: parsed.count };
    });
}

/** What each root's record names of the builds, and the stamp that moves it up only — never on an erased tree's (#1614). */
function stamps(
  db: DatabaseSync,
  refuseErased: ErasedWriteGuard,
): Pick<BuildStore, "stampExecution" | "executionBuild"> {
  return {
    executionBuild: (tenantId, root) => Promise.resolve(executionOf(db, tenantId, root)),
    // in a promise's executor: an erased tree's refusal rejects, never throws at the call
    stampExecution: (stamp) =>
      new Promise((resolve) => {
        resolve(stampedOn(db, refuseErased, stamp));
      }),
  };
}

/** The stamp written in one transaction: the erased check of its tree first. */
function stampedOn(
  db: DatabaseSync,
  refuseErased: ErasedWriteGuard,
  stamp: BuildStamp,
): StampOutcome {
  return inTransaction(db, () => {
    refuseErased(stamp, "stampExecution");
    const { build } = stamp;
    db.prepare(
      "INSERT OR IGNORE INTO agboss_execution_builds VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      stamp.tenantId,
      stamp.rootExecutionId,
      stamp.application,
      build.buildId,
      build.snapshotHash,
      build.buildSequence,
      build.buildId,
      build.snapshotHash,
      build.buildSequence,
      stamp.unattestedReason ?? null,
    );
    const moved = db
      .prepare(
        `UPDATE agboss_execution_builds SET latest_build_id = ?, latest_snapshot_hash = ?, latest_build_sequence = ?
               WHERE tenant_id = ? AND root_execution_id = ? AND latest_build_sequence <= ?`,
      )
      .run(
        build.buildId,
        build.snapshotHash,
        build.buildSequence,
        stamp.tenantId,
        stamp.rootExecutionId,
        build.buildSequence,
      );
    // Stryker disable next-line OptionalChaining: the row was inserted or existed a statement before, in this transaction: it is never missing
    const latest = executionOf(db, stamp.tenantId, stamp.rootExecutionId)?.latest ?? build;
    return { isStamped: Number(moved.changes) > 0, latest };
  });
}

/** The snapshots, the resting executions and the stamps of the build store. */
export const buildExecutionMethods = (
  db: DatabaseSync,
  refuseErased: ErasedWriteGuard,
  queued: QueuedSnapshots,
): Pick<
  BuildStore,
  | "findSnapshot"
  | "listSnapshots"
  | "sweepSnapshots"
  | "strandedRoots"
  | "restingCounts"
  | "stampExecution"
  | "executionBuild"
> => ({
  ...snapshots(db, queued),
  ...resting(db),
  ...stamps(db, refuseErased),
});
