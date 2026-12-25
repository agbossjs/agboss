import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildStore } from "../../turns/index.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import { refusedUnlessHeld } from "../stamp-fence.js";
import type { StampGuards } from "../../turns/index.js";
import type { Clock } from "../clock.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";

/**
 * The build store (#1465, ADR-0043) on a file other processes share: each call is one operation of the connection —
 * it waits for another process's lock asynchronously and tries again while SQLite answers busy (`SqliteConnection.serve`,
 * the policy of the lease and fence stores), and never meets a `runOnce` transaction of this process half way. Every
 * statement of the store is synchronous and takes the write lock first (`BEGIN IMMEDIATE`), so a busy answer means
 * nothing ran and the retry runs the call once. An instance registering, beating and stamping never answers
 * `database is locked`.
 */
export function servedBuildStore(store: BuildStore, connection: SqliteConnection): BuildStore {
  const on =
    <TArgs extends unknown[], TValue>(
      call: (...args: TArgs) => Promise<TValue>,
    ): ((...args: TArgs) => Promise<TValue>) =>
    (...args) =>
      connection.serve(() => call(...args));
  return {
    registerBuild: on(store.registerBuild),
    activateBuild: on(store.activateBuild),
    heartbeatBuild: on(store.heartbeatBuild),
    retireInstance: on(store.retireInstance),
    liveBuilds: on(store.liveBuilds),
    listBuilds: on(store.listBuilds),
    buildSequenceOf: on(store.buildSequenceOf),
    findSnapshot: on(store.findSnapshot),
    ensureSnapshot: on(store.ensureSnapshot),
    listSnapshots: on(store.listSnapshots),
    stampExecution: on(store.stampExecution),
    executionBuild: on(store.executionBuild),
    strandedRoots: on(store.strandedRoots),
    restingCounts: on(store.restingCounts),
    sweepSnapshots: on(store.sweepSnapshots),
    forgetExecutionBuilds: on(store.forgetExecutionBuilds),
    ...(store.unrecordedBuilds === undefined
      ? {}
      : { unrecordedBuilds: on(store.unrecordedBuilds) }),
  };
}

const LeaseRow = z
  .object({ lease_epoch: z.number(), released: z.number(), expires_at: z.number() })
  .transform((row) => ({
    token: row.lease_epoch,
    isReleased: row.released !== 0,
    expiresAt: row.expires_at,
  }));

/** The lease check of a build's stamp (#1614) over this file's lease rows, in the caller's `BEGIN IMMEDIATE`. */
const sqliteStampFence =
  (database: DatabaseSync, now: () => Date) =>
  (tree: ExecutionTree, token: number): void => {
    const row = database
      .prepare(
        "SELECT lease_epoch, released, expires_at FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .get(tree.tenantId, tree.rootExecutionId);
    refusedUnlessHeld(
      tree,
      token,
      row === undefined ? undefined : LeaseRow.parse(row),
      now().getTime(),
    );
  };

/** What a write of the records is checked against in its own transaction, on this file's rows. */
export const stampGuardsOn = (database: DatabaseSync, clock: Pick<Clock, "now">): StampGuards => ({
  // the marks of this file, read first (#1614): erased, or being or was collected (#1689)
  refuseErased: (tree, writer) => {
    refusedIfGone(database, tree, writer);
  },
  // the lease row of this file, read inside the stamp's own `BEGIN IMMEDIATE` (#1614)
  fence: sqliteStampFence(database, () => clock.now()),
});
