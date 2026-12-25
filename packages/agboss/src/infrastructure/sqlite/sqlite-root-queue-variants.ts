import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RootClaimEligibility } from "../root-claim.js";
import {
  ENDED_HOUR_MS,
  NOT_ENDED,
  type EndedOfVariant,
  type QueuedOfVariant,
} from "../root-queue-results.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { notedOver } from "./sqlite-root-over.js";
import { PARKED } from "./sqlite-root-queue-reads.js";
import { entriesJson, IS_ENTRY_SQL } from "./sqlite-root-queue-rows.js";

/** The queued roots of experiments in `root_execution_queue` (#1665): their release to control, in one transaction, and their count. */

interface Chosen {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

/** Releases the rows `chosen` picks (queued, and parked when `includeParked`): a shadow is dropped, its id told that it is over (#1689), any other is a plain root of control again; how many. */
function released(
  connection: SqliteConnection,
  at: number,
  { sql, params }: Chosen,
  includeParked = false,
): number {
  const { database } = connection;
  const open = includeParked ? `(status = ? OR (${PARKED}))` : "status = ?";
  return connection.transaction(() => {
    const queued = [ExecutionRecordStatus.Queued, ...params];
    const shadows = `${open} AND is_shadow_dry_run = 1 AND ${sql}`;
    notedOver(database, { sql: shadows, values: queued }, at);
    const dropped = database
      .prepare(`DELETE FROM root_execution_queue WHERE ${shadows}`)
      .run(...queued).changes;
    const freed = database
      .prepare(
        `UPDATE root_execution_queue SET target_build_id = NULL, target_profile = NULL, experiment_id = NULL,
           variant_id = NULL WHERE ${open} AND ${sql}`,
      )
      .run(...queued).changes;
    return Number(dropped) + Number(freed);
  });
}

/** `RootExecutionQueueRepository.releasePinnedBuildForExperiment` (queued and parked rows, #1890). */
export const releasedOfExperiment = (
  connection: SqliteConnection,
  at: number,
  experimentId: string,
  variantId: string | undefined,
): number =>
  released(
    connection,
    at,
    variantId === undefined
      ? { sql: "experiment_id = ?", params: [experimentId] }
      : { sql: "experiment_id = ? AND variant_id = ?", params: [experimentId, variantId] },
    true,
  );

/** `RootExecutionQueueRepository.releaseUnstartablePins`. */
export const releasedUnstartable = (
  connection: SqliteConnection,
  at: number,
  eligibility: RootClaimEligibility,
  queuedBefore: Date,
): number =>
  eligibility.selfBuildId === undefined
    ? 0
    : released(connection, at, {
        sql: `target_build_id = ? AND queued_at < ? AND snapshot_hash IS NOT NULL AND NOT ${IS_ENTRY_SQL}`,
        params: [eligibility.selfBuildId, queuedBefore.getTime(), entriesJson(eligibility)],
      });

const VariantRow = z.object({
  experiment_id: z.string(),
  variant_id: z.string(),
  build: z.string().nullable(),
  profile: z.string().nullable(),
  shadow: z.number(),
  queued: z.number(),
  oldest: z.number(),
});

/** `RootExecutionQueueRepository.queuedOfVariants`: one aggregate over the claims index's `status` prefix. */
export const queuedOfVariantsOf = (database: DatabaseSync): readonly QueuedOfVariant[] =>
  database
    .prepare(
      `SELECT experiment_id, variant_id, target_build_id AS build, target_profile AS profile,
         COALESCE(is_shadow_dry_run, 0) AS shadow, COUNT(*) AS queued, MIN(queued_at) AS oldest
       FROM root_execution_queue
       WHERE status = ? AND erased = 0 AND experiment_id IS NOT NULL AND variant_id IS NOT NULL
       GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`,
    )
    .all(ExecutionRecordStatus.Queued)
    .map((found) => {
      const row = VariantRow.parse(found);
      return {
        experimentId: row.experiment_id,
        variantId: row.variant_id,
        targetBuildId: row.build ?? undefined,
        targetProfile: row.profile ?? undefined,
        isShadowDryRun: row.shadow === 1,
        queued: row.queued,
        oldestQueuedAt: new Date(row.oldest),
      };
    });

const EndedRow = z.object({ variant_id: z.string(), hour: z.number(), ended: z.number() });

/** `RootExecutionQueueRepository.endedOfExperiment`: one aggregate over the index of the experiments' ended rows. */
export const endedOfExperimentOf = (
  database: DatabaseSync,
  experimentId: string,
): readonly EndedOfVariant[] =>
  database
    .prepare(
      `SELECT variant_id, ended_at / ${String(ENDED_HOUR_MS)} AS hour, COUNT(*) AS ended
       FROM root_execution_queue
       WHERE experiment_id = ? AND variant_id IS NOT NULL AND ended_at IS NOT NULL AND claimed_at IS NOT NULL
         AND erased = 0 AND is_shadow_dry_run IS NOT 1 AND status NOT IN (${NOT_ENDED.map(() => "?").join(", ")})
       GROUP BY 1, 2 ORDER BY 1, 2`,
    )
    .all(experimentId, ...NOT_ENDED)
    .map((found) => {
      const row = EndedRow.parse(found);
      return {
        variantId: row.variant_id,
        hourStartMs: row.hour * ENDED_HOUR_MS,
        ended: row.ended,
      };
    });
