import type { DatabaseSync } from "node:sqlite";
import type { BuildStamp, BuildStore, StampFence, StampOutcome } from "./build-types.js";
import { executionOf, inTransaction } from "./builds-rows.js";
import type { ErasedWriteGuard } from "./types.js";

/** What a stamp is checked against in its own transaction: the erased mark of its tree, then the lease it is written under. */
export interface StampGuards {
  readonly refuseErased: ErasedWriteGuard;
  /** Absent: a store off the backend of the leases proves none. */
  readonly fence?: StampFence | undefined;
}

/** What each root's record names of the builds, and the stamp that moves it up only — never on an erased tree's (#1614). */
export function stamps(
  db: DatabaseSync,
  guards: StampGuards,
): Pick<BuildStore, "stampExecution" | "executionBuild"> {
  return {
    executionBuild: (tenantId, root) => Promise.resolve(executionOf(db, tenantId, root)),
    // in a promise's executor: an erased tree's refusal and a lost lease's reject, never throw at the call
    stampExecution: (stamp) =>
      new Promise((resolve) => {
        resolve(stampedOn(db, guards, stamp));
      }),
  };
}

/** The stamp written in one transaction: the erased check of its tree first, then its lease (a holder taken over stamps nothing). */
function stampedOn(
  db: DatabaseSync,
  { refuseErased, fence }: StampGuards,
  stamp: BuildStamp,
): StampOutcome {
  return inTransaction(db, () => {
    refuseErased(stamp, "stampExecution");
    if (stamp.leaseToken !== undefined) fence?.(stamp, stamp.leaseToken);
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
