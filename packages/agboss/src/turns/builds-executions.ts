import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type {
  BuildStore,
  RestingCount,
  RestingRoot,
  RestingRootPage,
  StrandedQuery,
} from "./build-types.js";
import { ExecutionRow } from "./builds-rows.js";
import { snapshotMethods, type QueuedSnapshots } from "./builds-snapshots.js";
import { stamps } from "./builds-stamp.js";
import type { ErasedWriteGuard } from "./types.js";

/** What the build store keeps of snapshots and of the builds each root execution rests under. */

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

/** The snapshots, the resting executions and the stamps of the build store. */
export const buildExecutionMethods = (
  db: DatabaseSync,
  queued: QueuedSnapshots,
  refuseErased: ErasedWriteGuard,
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
  ...snapshotMethods(db, queued),
  ...resting(db),
  ...stamps(db, refuseErased),
});
