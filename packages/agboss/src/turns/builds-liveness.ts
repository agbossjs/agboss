import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildStore, LiveBuild } from "./build-types.js";
import { BuildRow, buildOf, inTransaction, refOf } from "./builds-rows.js";

const Alive = BuildRow.extend({ instances: z.number(), canary_instances: z.number() });

const Unavailable = z.object({
  build_id: z.string(),
  profile: z.string(),
  instances: z.number(),
  canary_instances: z.number(),
});

const UNAVAILABLE = `SELECT i.build_id, p.value AS profile, COUNT(*) AS instances, SUM(i.is_canary) AS canary_instances
  FROM agboss_build_instances i, json_each(i.unavailable_profiles) p
  WHERE i.application_name = ? AND i.beat_at >= ? AND i.is_worker = 1
  GROUP BY i.build_id, p.value ORDER BY p.value`;

/** The profiles workers alive cannot run (#1665), by their build. */
function unavailableIn(
  db: DatabaseSync,
  application: string,
  since: number,
): (buildId: string) => Pick<LiveBuild, "unavailableProfiles"> {
  const rows = db
    .prepare(UNAVAILABLE)
    .all(application, since)
    .map((row) => Unavailable.parse(row));
  return (buildId) => {
    const own = rows
      .filter((row) => row.build_id === buildId)
      .map(({ profile, instances, canary_instances: canaryInstances }) => {
        return { profile, instances, canaryInstances };
      });
    return own.length === 0 ? {} : { unavailableProfiles: own };
  };
}

const LIVE = `SELECT b.build_id, b.snapshot_hash, b.build_sequence, COUNT(*) AS instances, SUM(i.is_canary) AS canary_instances
  FROM agboss_build_instances i JOIN agboss_builds b
    ON b.application_name = i.application_name AND b.build_id = i.build_id
  WHERE i.application_name = ? AND i.beat_at >= ? AND i.is_worker = 1
  GROUP BY b.build_id, b.snapshot_hash, b.build_sequence ORDER BY b.build_sequence`;

/** The liveness rows: an instance's beat, and the builds alive since an instant. */
export function liveness(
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
            "INSERT OR REPLACE INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker, is_canary, unavailable_profiles) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(
            beat.application,
            beat.instanceId,
            beat.buildId,
            beat.snapshotHash,
            beat.at,
            beat.isWorker === false ? 0 : 1,
            beat.isCanary === true ? 1 : 0,
            JSON.stringify(beat.unavailableProfiles ?? []),
          );
          return own.buildSequence;
        }),
      ),
    liveBuilds: (application, since) => {
      const unavailableOf = unavailableIn(db, application, since);
      return Promise.resolve(
        db
          .prepare(LIVE)
          .all(application, since)
          .map((row): LiveBuild => {
            const alive = Alive.parse(row);
            const { instances, canary_instances: canaryInstances } = alive;
            return {
              ...refOf(alive),
              ...{ instances, canaryInstances },
              ...unavailableOf(alive.build_id),
            };
          }),
      );
    },
  };
}
